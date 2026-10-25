#pragma once

#include "combat_core.hpp"
#include "state_store.hpp"

#include <set>
#include <utility>

namespace regional_combat {

// Adapter must supply the COMPLETE player-army roster from one atomic snapshot.
// snapshot_id increases for each observation; session_id changes on every load.
// Each army carries a geographical range graph. Preview needs no exact_routes;
// movement requires native legal route evidence only for that army's current origin.
struct SnapshotBatch {
    std::string session_id;
    std::uint64_t snapshot_id{};
    std::int64_t day{};
    bool complete_roster{};
    std::vector<WorldSnapshot> armies;
};
struct ArmyDecision { ArmyKey army; Decision decision; };

// These are explicit native lifecycle observations, never file-watch/mtime events.
// The digest must identify bytes actually serialized/loaded by that operation.
struct SaveCompletedEvent {
    std::string session_id;
    std::uint64_t snapshot_id{};
    std::string operation_id;
    std::filesystem::path save_path;
    std::string serialized_content_sha256;
};
struct LoadCompletedEvent {
    std::string session_id;
    std::uint64_t snapshot_id{};
    std::filesystem::path save_path;
    std::string loaded_content_sha256;
};

// Read-only helper for native hooks/tests; calling it alone is NOT evidence that
// a file corresponds to the running world's snapshot.
std::optional<std::string> SaveContentDigest(const std::filesystem::path& path);

class SaveCapture {
    friend class CombatSession;
    std::uint64_t owner_{}, epoch_{}, nonce_{};
    SaveCapture(std::uint64_t owner, std::uint64_t epoch, std::uint64_t nonce)
        : owner_(owner), epoch_(epoch), nonce_(nonce) {}
public:
    SaveCapture(const SaveCapture&) = delete;
    SaveCapture& operator=(const SaveCapture&) = delete;
    SaveCapture(SaveCapture&&) noexcept = default;
    SaveCapture& operator=(SaveCapture&&) noexcept = default;
};
class CompletedSaveTicket {
    friend class CombatSession;
    std::uint64_t owner_{}, epoch_{}, nonce_{};
    CompletedSaveTicket(std::uint64_t owner, std::uint64_t epoch, std::uint64_t nonce)
        : owner_(owner), epoch_(epoch), nonce_(nonce) {}
public:
    CompletedSaveTicket(const CompletedSaveTicket&) = delete;
    CompletedSaveTicket& operator=(const CompletedSaveTicket&) = delete;
    CompletedSaveTicket(CompletedSaveTicket&&) noexcept = default;
    CompletedSaveTicket& operator=(CompletedSaveTicket&&) noexcept = default;
};

// All methods run on one adapter/game thread. Background save completion must be
// marshalled to that thread with the original operation/snapshot identity.
class CombatSession {
public:
    explicit CombatSession(StateStore store);
    CombatSession(const CombatSession&) = delete;
    CombatSession& operator=(const CombatSession&) = delete;
    CombatSession(CombatSession&&) = delete;
    CombatSession& operator=(CombatSession&&) = delete;

    bool start(const SnapshotBatch& world); // Starts disabled; invalidates all old tickets.
    void end(); // Stops scheduling; never emits orders into an unloading world.
    StoreResult restore_loaded(const SnapshotBatch& world, const LoadCompletedEvent& loaded);
    bool observe(const SnapshotBatch& world); // Invalid input ends the session.
    std::vector<ArmyDecision> tick();

    const Controller* controller(ArmyKey army) const;
    bool enable(ArmyKey army);
    Decision disable(ArmyKey army);
    void manual_command(ArmyKey army);
    Decision defeated(ArmyKey army);
    bool command_result(const std::string& session_id, ArmyKey army,
                        std::uint64_t sequence, CommandOutcome outcome);
    bool split(ArmyKey original, const WorldSnapshot& new_army);
    bool merge(ArmyKey primary, ArmyKey consumed);
    bool begin_settings(ArmyKey army);
    bool set_draft_radius(ArmyKey army, int radius);
    bool apply_settings(ArmyKey army);
    void cancel_settings(ArmyKey army);
    std::vector<ProvinceId> preview(ArmyKey army) const;

    // Invoke synchronously at the native save's world-snapshot boundary. The
    // captured configuration is immutable even if play continues during saving.
    std::optional<SaveCapture> capture_save(std::uint64_t snapshot_id,
                                          const std::string& operation_id);
    std::optional<CompletedSaveTicket> complete_save(const SaveCapture& capture,
                                                   const SaveCompletedEvent& completed);
    StoreResult commit(const CompletedSaveTicket& ticket); // Single successful/attempted use.

    const std::string& session_id() const noexcept { return session_id_; }
    std::uint64_t snapshot_id() const noexcept { return snapshot_id_; }

private:
    using Key = std::pair<std::uint64_t, std::uint64_t>;
    struct PendingSave {
        std::uint64_t snapshot_id{};
        std::string operation_id;
        std::vector<StoredArmy> armies;
        std::filesystem::path path;
        std::string digest;
    };
    StateStore store_;
    std::uint64_t owner_{}, epoch_{}, next_nonce_{};
    std::string session_id_;
    std::uint64_t snapshot_id_{};
    std::int64_t day_{};
    bool roster_dirty_{};
    std::set<std::string> used_session_ids_;
    std::set<std::string> used_operation_ids_;
    std::map<Key, Controller> controllers_;
    std::map<Key, WorldSnapshot> worlds_;
    std::map<std::uint64_t, PendingSave> captures_, completed_;

    bool validate(const SnapshotBatch& world) const;
    Controller* mutable_controller(ArmyKey army);
    const WorldSnapshot* snapshot(ArmyKey army) const;
};
} // namespace regional_combat
