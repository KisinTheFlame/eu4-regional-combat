#include "../src/combat_session.hpp"

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <chrono>
#include <cstdlib>
#include <fstream>
#include <iostream>

using namespace regional_combat;

namespace {
int scenarios{};
#define CHECK(expression) do { if (!(expression)) { \
    std::cerr << "CHECK failed at line " << __LINE__ << ": " #expression "\n"; \
    std::exit(1); } } while (false)
constexpr ArmyKey first{10, 1};
constexpr ArmyKey second{11, 2};

SnapshotBatch batch(const std::string& session, std::uint64_t snapshot = 1, std::int64_t day = 100) {
    SnapshotBatch result{session, snapshot, day, true, {}};
    for (const auto army : {first, second}) {
        WorldSnapshot world;
        world.session_id = session; world.complete = true; world.day = day;
        world.simulation_graph_allowed = true;
        world.army.key = army; world.army.province = 1;
        world.provinces = {{1, {1, true, false}}, {2, {2, true, false}}, {3, {3, true, false}}};
        world.range_edges = {{1, {2}}, {2, {1, 3}}, {3, {2}}};
        result.armies.push_back(world);
    }
    return result;
}
void write(const std::filesystem::path& path, const std::string& text) {
    std::ofstream file(path, std::ios::binary | std::ios::trunc);
    file << text; file.close(); CHECK(file.good());
}
std::string hash(const std::filesystem::path& path) {
    const auto result = SaveContentDigest(path); CHECK(result); return *result;
}
SaveCompletedEvent completion(const SnapshotBatch& world, const std::string& operation,
                              const std::filesystem::path& path) {
    return {world.session_id, world.snapshot_id, operation, path, hash(path)};
}
void scenario(const char* name) { ++scenarios; std::cout << "PASS " << name << '\n'; }
} // namespace

int main() {
    // This test writes only a new, unique temporary directory; no EU4 path is used.
    const auto root = std::filesystem::temp_directory_path() /
        ("regional-combat-session-test-" + std::to_string(GetCurrentProcessId()) + "-" +
         std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    CHECK(std::filesystem::create_directory(root));
    const auto save = root / "fake.eu4";
    write(save, "synthetic save 1\n");
    StateStore store(root / "sidecars");
    {
        auto world = batch("save-session"); CombatSession session(store); CHECK(session.start(world));
        CHECK(session.enable(first)); CHECK(session.begin_settings(first));
        CHECK(session.set_draft_radius(first, 2)); CHECK(session.apply_settings(first));
        auto capture = session.capture_save(1, "save-1"); CHECK(capture);
        CHECK(!session.capture_save(1, "save-1"));
        CHECK(!session.capture_save(0, "save-wrong"));
        CHECK(session.begin_settings(first)); CHECK(session.set_draft_radius(first, 0));
        CHECK(session.apply_settings(first)); // Must NOT alter frozen save-side configuration.
        auto event = completion(world, "save-1", save);
        auto ticket = session.complete_save(*capture, event); CHECK(ticket);
        CHECK(!session.complete_save(*capture, event));
        CHECK(session.commit(*ticket)); CHECK(!session.commit(*ticket));
        const auto saved = store.Restore(save); CHECK(saved); CHECK(saved.armies.size() == 2);
        CHECK(saved.armies[0].enabled); CHECK(saved.armies[0].radius == 2);
        CHECK(!saved.armies[1].enabled);
        scenario("explicit completed ticket commits frozen settings once");
    }
    {
        auto loaded = batch("loaded-session"); CombatSession session(store);
        CHECK(session.restore_loaded(loaded, {loaded.session_id, 1, save, hash(save)}));
        CHECK(session.controller(first)->configuration().enabled);
        CHECK(session.controller(first)->configuration().radius == 2);
        CHECK(!session.controller(second)->configuration().enabled);
        CHECK(!session.controller(first)->target());
        auto next = batch("loaded-session", 2, 101);
        next.armies[0].enemies = {{{20, 1}, 3, true, true}};
        CHECK(session.observe(next)); const auto decisions = session.tick();
        CHECK(decisions[0].decision.command.kind == CommandKind::Move);
        CHECK(decisions[0].decision.command.destination == ProvinceId{3});
        CHECK(session.command_result(next.session_id, first,
                                     decisions[0].decision.command.sequence, CommandOutcome::Accepted));
        CHECK(!session.capture_save(2, "stale-after-order"));
        CHECK(session.observe(batch("loaded-session", 3, 101)));
        CHECK(session.capture_save(3, "fresh-after-order"));
        scenario("load restores exact identities and recomputes target with fresh snapshot required after orders");
    }
    {
        auto world = batch("completion-checks"); CombatSession session(store); CHECK(session.start(world));
        auto capture = session.capture_save(1, "check"); CHECK(capture);
        auto event = completion(world, "check", save);
        event.snapshot_id = 2; CHECK(!session.complete_save(*capture, event));
        event.snapshot_id = 1; event.session_id = "another"; CHECK(!session.complete_save(*capture, event));
        event.session_id = world.session_id; event.operation_id = "another";
        CHECK(!session.complete_save(*capture, event));
        event.operation_id = "check"; event.serialized_content_sha256 = std::string(64, '0');
        CHECK(!session.complete_save(*capture, event));
        event.serialized_content_sha256 = hash(save); CHECK(session.complete_save(*capture, event));
        scenario("completion requires exact session snapshot operation and serialized-byte digest");
    }
    {
        auto world = batch("bytes-change"); CombatSession session(store); CHECK(session.start(world));
        auto capture = session.capture_save(1, "change"); CHECK(capture);
        auto ticket = session.complete_save(*capture, completion(world, "change", save)); CHECK(ticket);
        write(save, "synthetic save changed after completed event\n");
        CHECK(!session.commit(*ticket)); CHECK(!session.commit(*ticket));
        CHECK(store.Restore(save).status == StoreStatus::Missing);
        scenario("save replacement after completion rejects sidecar commit without mtime inference");
    }
    {
        auto world = batch("old-epoch"); CombatSession session(store); CHECK(session.start(world));
        auto capture = session.capture_save(1, "old"); CHECK(capture);
        auto ticket = session.complete_save(*capture, completion(world, "old", save)); CHECK(ticket);
        auto pending = session.capture_save(1, "pending"); CHECK(pending);
        CHECK(session.start(batch("new-epoch")));
        CHECK(!session.commit(*ticket));
        CHECK(!session.complete_save(*pending, completion(world, "pending", save)));
        CHECK(!session.controller(first)->configuration().enabled);
        scenario("load transition invalidates completed and pending tickets");
    }
    {
        auto world = batch("foreign-owner"); CombatSession source(store), other(store);
        CHECK(source.start(world)); CHECK(other.start(world));
        auto capture = source.capture_save(1, "owner"); CHECK(capture);
        CHECK(!other.complete_save(*capture, completion(world, "owner", save)));
        auto ticket = source.complete_save(*capture, completion(world, "owner", save)); CHECK(ticket);
        CHECK(!other.commit(*ticket));
        scenario("tickets cannot be used by a different session object");
    }
    {
        auto world = batch("async-save"); CombatSession session(store); CHECK(session.start(world));
        CHECK(session.enable(first)); auto capture = session.capture_save(1, "async"); CHECK(capture);
        CHECK(session.observe(batch("async-save", 2, 101)));
        session.manual_command(first);
        auto ticket = session.complete_save(*capture, completion(world, "async", save)); CHECK(ticket);
        CHECK(session.commit(*ticket)); CHECK(store.Restore(save).armies[0].enabled);
        scenario("async save can finish after world advances using captured configuration");
    }
    {
        CombatSession session(store); CHECK(session.start(batch("before-missing"))); CHECK(session.enable(first));
        auto world = batch("missing-load"); const auto missing = root / "missing.eu4";
        CHECK(!session.restore_loaded(world, {world.session_id, 1, missing, std::string(64, '0')}));
        CHECK(!session.controller(first)->configuration().enabled);
        scenario("failed load verification disables old tasks before attempting restore");
    }
    {
        auto world = batch("identity-load"); ++world.armies[0].army.key.generation;
        CombatSession session(store);
        CHECK(!session.restore_loaded(world, {world.session_id, 1, save, hash(save)}));
        CHECK(!session.controller(world.armies[0].army.key)->configuration().enabled);
        CHECK(!session.controller(second)->configuration().enabled);
        scenario("army generation mismatch fails whole restore without partial activation");
    }
    {
        auto world = batch("bad-load-digest"); CombatSession session(store);
        CHECK(!session.restore_loaded(world, {world.session_id, 1, save, std::string(64, 'a')}));
        CHECK(!session.controller(first)->configuration().enabled);
        scenario("loaded-world digest must match actual current save bytes");
    }
    {
        auto world = batch("lifecycle"); CombatSession session(store); CHECK(session.start(world));
        CHECK(session.enable(first)); auto child = world.armies[0]; child.army.key = {12, 1};
        CHECK(session.split(first, child)); CHECK(session.controller(first)->configuration().enabled);
        CHECK(!session.controller(child.army.key)->configuration().enabled);
        CHECK(!session.capture_save(1, "unobserved-split"));
        CHECK(session.merge(first, child.army.key)); CHECK(!session.controller(child.army.key));
        CHECK(session.controller(first)->configuration().enabled);
        CHECK(session.enable(second)); CHECK(session.merge(second, first));
        CHECK(!session.controller(first)); CHECK(session.controller(second)->configuration().enabled);
        CHECK(session.defeated(second).notification == Notification::DisabledAfterDefeat);
        CHECK(session.defeated(second).notification == Notification::None);
        scenario("split merge and defeat propagate through multi-army session");
    }
    {
        auto world = batch("manual"); CombatSession session(store); CHECK(session.start(world));
        CHECK(session.enable(first)); session.manual_command(first);
        CHECK(!session.controller(first)->configuration().enabled);
        for (const auto& result : session.tick()) CHECK(result.decision.command.kind == CommandKind::None);
        CHECK(session.enable(second)); CHECK(session.merge(first, second));
        CHECK(!session.controller(first)->configuration().enabled);
        scenario("manual command stays authoritative and disabled merge primary remains disabled");
    }
    {
        auto world = batch("invalid-roster"); CombatSession session(store); CHECK(session.start(world));
        CHECK(session.enable(first)); auto capture = session.capture_save(1, "invalid"); CHECK(capture);
        auto incomplete = batch("invalid-roster", 2); incomplete.complete_roster = false;
        CHECK(!session.observe(incomplete)); CHECK(session.session_id().empty());
        CHECK(!session.controller(first));
        CHECK(!session.complete_save(*capture, completion(world, "invalid", save)));
        CHECK(!session.start(world));
        scenario("incomplete roster ends scheduling invalidates saves and rejects reused load identity");
    }
    {
        auto world = batch("duplicate-roster"); world.armies.push_back(world.armies[0]);
        CombatSession session(store); CHECK(!session.start(world));
        CHECK(session.start(batch("snapshot-order")));
        CHECK(!session.observe(batch("snapshot-order", 1)));
        CHECK(session.session_id().empty());
        scenario("duplicate army roster and repeated snapshot revision fail closed");
    }
    {
        auto world = batch("command-feedback"); world.armies[0].enemies = {{{20, 1}, 3, true, true}};
        CombatSession session(store); CHECK(session.start(world)); CHECK(session.enable(first));
        const auto issued = session.tick()[0].decision.command;
        CHECK(issued.kind == CommandKind::Move);
        CHECK(!session.command_result("stale-session", first, issued.sequence, CommandOutcome::Accepted));
        CHECK(!session.command_result(world.session_id, second, issued.sequence, CommandOutcome::Accepted));
        CHECK(!session.command_result(world.session_id, first, issued.sequence + 1, CommandOutcome::Accepted));
        CHECK(session.command_result(world.session_id, first, issued.sequence, CommandOutcome::Rejected));
        CHECK(session.tick()[0].decision.command.kind == CommandKind::None);
        auto next = world; next.snapshot_id = 2; ++next.day;
        for (auto& army : next.armies) army.day = next.day;
        CHECK(session.observe(next)); const auto retry = session.tick()[0].decision.command;
        CHECK(retry.kind == CommandKind::Move); CHECK(retry.sequence > issued.sequence);
        CHECK(!session.command_result(world.session_id, first, issued.sequence, CommandOutcome::Accepted));
        CHECK(session.command_result(world.session_id, first, retry.sequence, CommandOutcome::Accepted));
        CHECK(session.start(batch("command-feedback-new-load")));
        CHECK(!session.command_result(world.session_id, first, retry.sequence, CommandOutcome::Accepted));
        scenario("session validates feedback identity and forwards rejected-command daily retry");
    }
    {
        auto world = batch("pending-save"); world.armies[0].enemies = {{{20, 1}, 3, true, true}};
        CombatSession session(store); CHECK(session.start(world)); CHECK(session.enable(first));
        const auto issued = session.tick()[0].decision.command;
        auto next = world; next.snapshot_id = 2; CHECK(session.observe(next));
        CHECK(!session.capture_save(2, "pending-command-save"));
        CHECK(session.command_result(world.session_id, first, issued.sequence, CommandOutcome::Accepted));
        CHECK(!session.capture_save(2, "unobserved-acceptance"));
        next.snapshot_id = 3; next.armies[0].army.destination = 3; CHECK(session.observe(next));
        CHECK(session.capture_save(3, "observed-acceptance"));
        scenario("save capture cannot bypass pending command through a fresh observation");
    }
    {
        auto world = batch("production-routes");
        for (auto& army : world.armies) { army.simulation_graph_allowed = false; army.snapshot_id = 1; }
        world.armies[0].enemies = {{{20, 1}, 3, true, true}};
        CombatSession session(store); CHECK(session.start(world)); CHECK(session.enable(first));
        CHECK(session.tick()[0].decision.status == Status::RoutesUnavailable);
        CHECK((session.preview(first) == std::vector<ProvinceId>{1, 2, 3}));
        world.snapshot_id = 2;
        for (auto& army : world.armies) {
            army.snapshot_id = 2;
            army.exact_routes = ExactRoutes{2, {{1, {true, "verified-native-context", {{1, 0}, {2, 1}, {3, 2}}}}}};
        }
        CHECK(session.observe(world)); const auto issued = session.tick()[0].decision.command;
        CHECK(issued.kind == CommandKind::Move);
        CHECK(session.command_result(world.session_id, first, issued.sequence, CommandOutcome::Accepted));
        world.snapshot_id = 3; // Nested world revision deliberately remains stale.
        CHECK(!session.observe(world)); CHECK(session.session_id().empty());
        scenario("production session requires current exact route evidence and matching snapshot revision");
    }
    {
        auto world = batch("fort-range");
        for (auto& army : world.armies) {
            army.simulation_graph_allowed = false; army.snapshot_id = world.snapshot_id;
            army.exact_routes = ExactRoutes{world.snapshot_id,
                {{1, {true, "actual-army-fort-context", {{1, 0}, {2, 1}}}}}};
        }
        world.armies[0].enemies = {{{20, 1}, 3, true, true}};
        world.armies[0].provinces[2].occupied_by_hostile = true;
        CombatSession session(store); CHECK(session.start(world)); CHECK(session.enable(first));
        CHECK((session.preview(first) == std::vector<ProvinceId>{1, 2, 3}));
        const auto issued = session.tick()[0].decision;
        CHECK(issued.status == Status::Recovering); CHECK(issued.command.destination == ProvinceId{2});
        CHECK(session.command_result(world.session_id, first, issued.command.sequence, CommandOutcome::Accepted));
        scenario("session preserves geographic preview while filtering fort-blocked movement targets");
    }
    std::cout << scenarios << " integration scenarios passed\n";
    // This is the unique synthetic test directory allocated above.
    CHECK(std::filesystem::equivalent(root.parent_path(), std::filesystem::temp_directory_path()));
    CHECK(root.filename().string().starts_with("regional-combat-session-test-"));
    std::filesystem::remove_all(root);
}
