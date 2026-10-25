#include "combat_session.hpp"

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>

#include <array>
#include <atomic>
#include <stdexcept>

#pragma comment(lib, "bcrypt.lib")

namespace regional_combat {
namespace {
using Key = std::pair<std::uint64_t, std::uint64_t>;
Key key(ArmyKey army) { return {army.id, army.generation}; }

struct ReadLease {
    HANDLE handle{INVALID_HANDLE_VALUE};
    explicit ReadLease(const std::filesystem::path& path)
        : handle(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                             OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr)) {}
    ~ReadLease() { if (handle != INVALID_HANDLE_VALUE) CloseHandle(handle); }
    ReadLease(const ReadLease&) = delete;
    ReadLease& operator=(const ReadLease&) = delete;
};

std::optional<std::string> digest(HANDLE file) {
    if (file == INVALID_HANDLE_VALUE) return {};
    BCRYPT_ALG_HANDLE algorithm{};
    BCRYPT_HASH_HANDLE hash{};
    if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0) return {};
    if (BCryptCreateHash(algorithm, &hash, nullptr, 0, nullptr, 0, 0) < 0) {
        BCryptCloseAlgorithmProvider(algorithm, 0); return {};
    }
    std::array<unsigned char, 65536> buffer{};
    DWORD count{};
    bool ok = true;
    for (;;) {
        if (!ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size()), &count, nullptr)) {
            ok = false; break;
        }
        if (!count) break;
        if (BCryptHashData(hash, buffer.data(), count, 0) < 0) { ok = false; break; }
    }
    std::array<unsigned char, 32> bytes{};
    if (ok) ok = BCryptFinishHash(hash, bytes.data(), static_cast<ULONG>(bytes.size()), 0) >= 0;
    BCryptDestroyHash(hash);
    BCryptCloseAlgorithmProvider(algorithm, 0);
    if (!ok) return {};
    constexpr char hex[] = "0123456789abcdef";
    std::string result;
    for (const auto byte : bytes) { result += hex[byte >> 4]; result += hex[byte & 15]; }
    return result;
}

Decision disabled() { return {}; }
StoreResult unconfirmed(const char* reason) { return {StoreStatus::Unconfirmed, reason}; }
} // namespace

std::optional<std::string> SaveContentDigest(const std::filesystem::path& path) {
    ReadLease file(path);
    return digest(file.handle);
}

CombatSession::CombatSession(StateStore store) : store_(std::move(store)) {
    static std::atomic<std::uint64_t> next_owner{};
    owner_ = ++next_owner;
}

void CombatSession::end() {
    for (auto& [id, controller] : controllers_) { (void)id; controller.manual_command(); }
    controllers_.clear(); worlds_.clear(); captures_.clear(); completed_.clear();
    used_operation_ids_.clear();
    session_id_.clear(); snapshot_id_ = 0; day_ = 0; roster_dirty_ = false;
    ++epoch_;
}

bool CombatSession::validate(const SnapshotBatch& world) const {
    if (!world.complete_roster || world.session_id.empty() || !world.snapshot_id) return false;
    std::set<Key> seen;
    for (const auto& army : world.armies) {
        if (army.session_id != world.session_id || army.day != world.day ||
            (!army.simulation_graph_allowed && army.snapshot_id != world.snapshot_id) ||
            !seen.insert(key(army.army.key)).second) return false;
        Controller validator(army.army.key);
        if (!validator.restore({army.army.key, 0, 5, false}, army, true)) return false;
    }
    return true;
}

bool CombatSession::start(const SnapshotBatch& world) {
    end();
    if (!validate(world) || used_session_ids_.contains(world.session_id)) return false;
    used_session_ids_.insert(world.session_id);
    session_id_ = world.session_id; snapshot_id_ = world.snapshot_id; day_ = world.day;
    for (const auto& army : world.armies) {
        controllers_.emplace(key(army.army.key), Controller(army.army.key));
        worlds_.emplace(key(army.army.key), army);
    }
    return true;
}

StoreResult CombatSession::restore_loaded(const SnapshotBatch& world, const LoadCompletedEvent& loaded) {
    if (!start(world)) return unconfirmed("Invalid or reused load session identity");
    if (loaded.session_id != session_id_ || loaded.snapshot_id != snapshot_id_ || loaded.save_path.empty())
        return unconfirmed("Load event does not identify this world snapshot");
    ReadLease file(loaded.save_path);
    const auto actual = digest(file.handle);
    if (!actual || *actual != loaded.loaded_content_sha256)
        return unconfirmed("Current save bytes do not match the native load event");
    const auto saved = store_.Restore(loaded.save_path);
    if (!saved) return {saved.status, saved.detail};
    auto restored = controllers_;
    for (const auto& army : saved.armies) {
        const ArmyKey identity{army.armyKey, army.generation};
        const auto found = restored.find(key(identity));
        const auto observed = worlds_.find(key(identity));
        if (found == restored.end() || observed == worlds_.end() ||
            !found->second.restore({identity, army.center, army.radius, army.enabled}, observed->second, true))
            return {StoreStatus::Invalid, "Saved army identity/configuration does not match loaded roster"};
    }
    controllers_.swap(restored);
    return {StoreStatus::Ok, {}};
}

bool CombatSession::observe(const SnapshotBatch& world) {
    if (session_id_.empty() || world.session_id != session_id_ ||
        world.snapshot_id <= snapshot_id_ || world.day < day_ || !validate(world)) {
        end(); return false;
    }
    std::map<Key, WorldSnapshot> next_worlds;
    std::map<Key, Controller> next_controllers;
    for (const auto& army : world.armies) {
        const auto id = key(army.army.key);
        const auto found = controllers_.find(id);
        if (found != controllers_.end()) next_controllers.emplace(id, found->second);
        else next_controllers.emplace(id, Controller(army.army.key));
        next_worlds.emplace(id, army);
    }
    controllers_.swap(next_controllers); worlds_.swap(next_worlds);
    snapshot_id_ = world.snapshot_id; day_ = world.day; roster_dirty_ = false;
    return true;
}

std::vector<ArmyDecision> CombatSession::tick() {
    std::vector<ArmyDecision> result;
    for (auto& [id, controller] : controllers_) {
        auto decision = controller.tick(worlds_.at(id));
        if (decision.command.kind != CommandKind::None) roster_dirty_ = true;
        result.push_back({controller.configuration().army, decision});
    }
    return result;
}

const Controller* CombatSession::controller(ArmyKey army) const {
    const auto found = controllers_.find(key(army));
    return found == controllers_.end() ? nullptr : &found->second;
}
Controller* CombatSession::mutable_controller(ArmyKey army) {
    const auto found = controllers_.find(key(army));
    return found == controllers_.end() ? nullptr : &found->second;
}
const WorldSnapshot* CombatSession::snapshot(ArmyKey army) const {
    const auto found = worlds_.find(key(army));
    return found == worlds_.end() ? nullptr : &found->second;
}

bool CombatSession::enable(ArmyKey army) {
    auto* c = mutable_controller(army); const auto* w = snapshot(army);
    return c && w && c->enable(*w);
}
Decision CombatSession::disable(ArmyKey army) {
    auto* c = mutable_controller(army); const auto* w = snapshot(army);
    if (!c || !w) return disabled();
    const auto result = c->disable(*w);
    if (result.command.kind != CommandKind::None) roster_dirty_ = true;
    return result;
}
void CombatSession::manual_command(ArmyKey army) {
    if (auto* c = mutable_controller(army)) { c->manual_command(); roster_dirty_ = true; }
}
Decision CombatSession::defeated(ArmyKey army) {
    if (auto* c = mutable_controller(army)) { roster_dirty_ = true; return c->defeated(); }
    return disabled();
}
bool CombatSession::command_result(const std::string& session_id, ArmyKey army,
                                   std::uint64_t sequence, CommandOutcome outcome) {
    if (session_id != session_id_) return false;
    auto* c = mutable_controller(army);
    if (!c || !c->command_result(sequence, outcome)) return false;
    roster_dirty_ = true; // Require a fresh world observation after native execution.
    return true;
}
bool CombatSession::split(ArmyKey original, const WorldSnapshot& new_army) {
    auto* c = mutable_controller(original);
    if (!c || controller(new_army.army.key) || new_army.session_id != session_id_ || new_army.day != day_) return false;
    Controller validator(new_army.army.key);
    if (!validator.restore({new_army.army.key, 0, 5, false}, new_army, true)) return false;
    controllers_.emplace(key(new_army.army.key), c->split_off(new_army.army.key));
    worlds_.emplace(key(new_army.army.key), new_army);
    roster_dirty_ = true;
    return true;
}
bool CombatSession::merge(ArmyKey primary, ArmyKey consumed) {
    auto* a = mutable_controller(primary); auto* b = mutable_controller(consumed);
    if (!a || !b || primary == consumed) return false;
    a->merge_from(*b);
    controllers_.erase(key(consumed)); worlds_.erase(key(consumed));
    roster_dirty_ = true;
    return true;
}
bool CombatSession::begin_settings(ArmyKey army) {
    auto* c = mutable_controller(army); const auto* w = snapshot(army);
    return c && w && c->begin_settings(*w);
}
bool CombatSession::set_draft_radius(ArmyKey army, int radius) {
    auto* c = mutable_controller(army); return c && c->set_draft_radius(radius);
}
bool CombatSession::apply_settings(ArmyKey army) {
    auto* c = mutable_controller(army); return c && c->apply_settings();
}
void CombatSession::cancel_settings(ArmyKey army) {
    if (auto* c = mutable_controller(army)) c->cancel_settings();
}
std::vector<ProvinceId> CombatSession::preview(ArmyKey army) const {
    const auto* c = controller(army); const auto* w = snapshot(army);
    return c && w ? c->preview(*w) : std::vector<ProvinceId>{};
}

std::optional<SaveCapture> CombatSession::capture_save(std::uint64_t snapshot_id,
                                                     const std::string& operation_id) {
    if (session_id_.empty() || roster_dirty_ || snapshot_id != snapshot_id_ || operation_id.empty() ||
        used_operation_ids_.contains(operation_id)) return {};
    PendingSave pending;
    pending.snapshot_id = snapshot_id; pending.operation_id = operation_id;
    for (const auto& [id, controller] : controllers_) {
        (void)id;
        if (controller.has_pending_command()) return {};
        const auto& config = controller.configuration();
        pending.armies.push_back({config.army.id, config.army.generation,
                                  config.enabled, config.center, config.radius});
    }
    used_operation_ids_.insert(operation_id);
    const auto nonce = ++next_nonce_;
    captures_.emplace(nonce, std::move(pending));
    return SaveCapture(owner_, epoch_, nonce);
}

std::optional<CompletedSaveTicket> CombatSession::complete_save(const SaveCapture& capture,
                                                              const SaveCompletedEvent& completed) {
    if (session_id_.empty() || capture.owner_ != owner_ || capture.epoch_ != epoch_) return {};
    const auto found = captures_.find(capture.nonce_);
    if (found == captures_.end() || completed.session_id != session_id_ ||
        completed.snapshot_id != found->second.snapshot_id ||
        completed.operation_id != found->second.operation_id || completed.save_path.empty()) return {};
    ReadLease file(completed.save_path);
    const auto actual = digest(file.handle);
    if (!actual || *actual != completed.serialized_content_sha256) return {};
    auto pending = std::move(found->second);
    pending.path = std::filesystem::absolute(completed.save_path).lexically_normal();
    pending.digest = *actual;
    captures_.erase(found);
    completed_.emplace(capture.nonce_, std::move(pending));
    return CompletedSaveTicket(owner_, epoch_, capture.nonce_);
}

StoreResult CombatSession::commit(const CompletedSaveTicket& ticket) {
    if (session_id_.empty() || ticket.owner_ != owner_ || ticket.epoch_ != epoch_)
        return unconfirmed("Save ticket belongs to another or ended session");
    const auto found = completed_.find(ticket.nonce_);
    if (found == completed_.end()) return unconfirmed("Save completion ticket missing or already consumed");
    auto pending = std::move(found->second);
    completed_.erase(found); // A failed attempt also consumes authority; recapture explicitly.
    ReadLease file(pending.path); // Blocks writes/replacement during both verification and Commit.
    const auto actual = digest(file.handle);
    if (!actual || *actual != pending.digest)
        return unconfirmed("Save bytes changed after the native completion event");
    return store_.Commit(pending.path, pending.armies, WorldSaveMatch::Confirmed);
}
} // namespace regional_combat
