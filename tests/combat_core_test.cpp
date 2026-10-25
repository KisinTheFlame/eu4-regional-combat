#include "../src/combat_core.hpp"

#include <cstdlib>
#include <iostream>
#include <string_view>

using namespace regional_combat;

namespace {
int scenarios = 0;
#define CHECK(expression) do { if (!(expression)) { \
    std::cerr << "CHECK failed at line " << __LINE__ << ": " #expression "\n"; \
    std::exit(1); } } while (false)

WorldSnapshot world() {
    WorldSnapshot w;
    w.complete = true;
    w.simulation_graph_allowed = true;
    w.session_id = "campaign-1/load-1";
    w.day = 100;
    w.army.key = {10, 2};
    w.army.province = 1;
    for (ProvinceId i = 1; i <= 8; ++i) {
        w.provinces[i] = {i, true, false};
        if (i > 1) w.range_edges[i].push_back(i - 1);
        if (i < 8) w.range_edges[i].push_back(i + 1);
    }
    return w;
}
Enemy enemy(std::uint64_t id, ProvinceId province) { return {{id, 1}, province, true, true}; }
Decision step(Controller& c, const WorldSnapshot& w) {
    const auto decision = c.tick(w);
    if (decision.command.kind != CommandKind::None)
        CHECK(c.command_result(decision.command.sequence, CommandOutcome::Accepted));
    return decision;
}
void radius(Controller& c, const WorldSnapshot& w, int value) {
    CHECK(c.begin_settings(w)); CHECK(c.set_draft_radius(value)); CHECK(c.apply_settings());
}
void move(const Decision& d, ProvinceId destination) {
    CHECK(d.command.kind == CommandKind::Move);
    CHECK(d.command.destination == destination);
}
void scenario(std::string_view name) { ++scenarios; std::cout << "PASS " << name << '\n'; }
} // namespace

int main() {
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); radius(c, w, 2);
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2, 3}));
        w.army.province = 3;
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2, 3}));
        scenario("BFS radius and fixed origin");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); radius(c, w, 3);
        w.range_edges[2] = {1};
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2}));
        w.range_edges[2].push_back(3);
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2, 3, 4}));
        scenario("dynamic access and strait changes");
    }
    {
        auto w = world(); w.provinces[2].occupied_by_hostile = true;
        w.enemies = {enemy(20, 5)}; Controller c(w.army.key); CHECK(c.enable(w));
        move(step(c, w), 5); CHECK(c.target()->kind == TargetKind::Enemy);
        scenario("enemy takes precedence over nearer lost province without strength gate");
    }
    {
        auto w = world(); w.enemies = {enemy(20, 5), enemy(21, 3)};
        w.provinces[3].owned_by_player = false;
        Controller c(w.army.key); CHECK(c.enable(w)); move(step(c, w), 3);
        scenario("nearest enemy can be on foreign land");
    }
    {
        auto w = world(); w.provinces[2] = {2, false, true};
        w.provinces[4].occupied_by_hostile = true;
        Controller c(w.army.key); CHECK(c.enable(w)); move(step(c, w), 4);
        scenario("only player-owned lost provinces recovered");
    }
    {
        auto w = world(); w.enemies = {enemy(20, 3), enemy(21, 2), enemy(22, 4)};
        w.enemies[0].visible = false; w.enemies[1].legally_attackable = false;
        Controller c(w.army.key); CHECK(c.enable(w)); move(step(c, w), 4);
        scenario("invisible and non-attackable enemies excluded");
    }
    {
        auto w = world(); w.enemies = {enemy(20, 5)};
        Controller c(w.army.key); CHECK(c.enable(w)); move(step(c, w), 5);
        w.army.destination = 5; w.enemies.push_back(enemy(21, 2)); ++w.day;
        CHECK(step(c, w).command.kind == CommandKind::None); CHECK(c.target()->enemy == ArmyKey(20, 1));
        scenario("valid enemy task not preempted by nearer enemy");
    }
    {
        auto w = world(); w.provinces[4].occupied_by_hostile = true;
        Controller c(w.army.key); CHECK(c.enable(w)); move(step(c, w), 4);
        w.army.destination = 4; w.enemies.push_back(enemy(21, 2)); ++w.day;
        CHECK(step(c, w).command.kind == CommandKind::None); CHECK(c.target()->kind == TargetKind::Recovery);
        w.provinces[4].occupied_by_hostile = false; ++w.day;
        move(step(c, w), 2);
        scenario("valid recovery not interrupted and completed recovery retargets");
    }
    {
        auto w = world(); w.enemies = {enemy(20, 3)};
        Controller c(w.army.key); CHECK(c.enable(w)); move(step(c, w), 3);
        w.army.destination = 3; w.enemies[0].province = 4; ++w.day;
        move(step(c, w), 4); CHECK(c.target()->enemy == ArmyKey(20, 1));
        scenario("moving enemy identity retained while destination updates");
    }
    {
        auto w = world(); w.enemies = {enemy(20, 3)};
        Controller c(w.army.key); CHECK(c.enable(w)); move(step(c, w), 3);
        w.army.province = 2; w.army.destination = 3; w.enemies[0].visible = false; ++w.day;
        move(step(c, w), 1); CHECK(c.target()->kind == TargetKind::Return);
        scenario("lost visibility abandons enemy rather than last-known pursuit");
    }
    {
        auto w = world(); w.enemies = {enemy(20, 3)};
        Controller c(w.army.key); CHECK(c.enable(w)); radius(c, w, 2); move(step(c, w), 3);
        w.army.destination = 3; w.enemies[0].province = 4; ++w.day;
        CHECK(step(c, w).command.kind == CommandKind::Stop);
        scenario("enemy moving outside fixed range cancels its order");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w));
        w.army.province = 4; move(step(c, w), 1); w.army.destination = 1;
        w.enemies.push_back(enemy(20, 5)); ++w.day; move(step(c, w), 5);
        scenario("return immediately yields to new enemy on next daily check");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w));
        w.army.province = 4; move(step(c, w), 1); w.army.destination = 1;
        w.provinces[3].occupied_by_hostile = true; ++w.day; move(step(c, w), 3);
        scenario("return also yields to new recovery target");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w));
        w.army.province = 4; w.range_edges[4] = {5}; w.range_edges[5] = {};
        auto d = step(c, w); CHECK(d.status == Status::CannotReturn); CHECK(d.notification == Notification::None);
        w.enemies.push_back(enemy(20, 5)); ++w.day; move(step(c, w), 5);
        scenario("blocked return waits but does not prevent reachable work");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w));
        w.army.province = 4; w.range_edges[4] = {};
        CHECK(step(c, w).status == Status::CannotReturn);
        w.range_edges[4] = {3, 5}; ++w.day; move(step(c, w), 1);
        scenario("blocked return retries after access restored");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); radius(c, w, 1);
        w.range_edges = {{1, {2, 3}}, {2, {4}}, {4, {3}}, {3, {1}}};
        w.army.province = 2; w.enemies = {enemy(20, 3)};
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2, 3})); move(step(c, w), 3);
        scenario("route may leave range while target remains inside");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); w.enemies = {enemy(20, 4)};
        move(step(c, w), 4); w.army.destination = 7; c.manual_command();
        CHECK(step(c, w).command.kind == CommandKind::None); CHECK(!c.configuration().enabled);
        scenario("manual takeover disables without cancelling player order");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w));
        CHECK(c.defeated().notification == Notification::DisabledAfterDefeat);
        CHECK(c.defeated().notification == Notification::None);
        ++w.day; CHECK(step(c, w).status == Status::Disabled);
        scenario("defeat disables and notifies exactly once");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); radius(c, w, 2);
        auto split = c.split_off({11, 1}); CHECK(c.configuration().enabled); CHECK(!split.configuration().enabled);
        Controller secondary({12, 1}); auto second_world = w; second_world.army.key = {12, 1};
        CHECK(secondary.enable(second_world)); const auto before = c.configuration();
        c.merge_from(secondary); CHECK(c.configuration() == before); CHECK(!secondary.configuration().enabled);
        scenario("split preserves original and merge preserves primary configuration");
    }
    {
        auto w = world(); Controller primary(w.army.key); Controller secondary({12, 1});
        auto sw = w; sw.army.key = {12, 1}; CHECK(secondary.enable(sw));
        primary.merge_from(secondary); CHECK(!primary.configuration().enabled);
        scenario("disabled merge primary does not inherit enabled secondary");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w));
        w.paused = true; CHECK(c.begin_settings(w)); CHECK(c.set_draft_radius(1));
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2})); CHECK(c.configuration().radius == 5);
        CHECK(step(c, w).command.kind == CommandKind::None); CHECK(c.apply_settings());
        CHECK(c.configuration().radius == 1); CHECK(c.configuration().center == 1);
        scenario("paused draft preview only changes live radius upon apply");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); w.enemies = {enemy(20, 4)};
        move(step(c, w), 4); w.army.destination = 4; w.army.movement_locked = true;
        radius(c, w, 1); CHECK(step(c, w).status == Status::OrdersBlocked);
        CHECK(step(c, w).command.kind == CommandKind::None);
        w.army.movement_locked = false; CHECK(step(c, w).command.kind == CommandKind::Stop);
        scenario("applied range cancellation deferred until movement unlocks");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); w.enemies = {enemy(20, 3)};
        w.army.in_battle = true; CHECK(step(c, w).command.kind == CommandKind::None);
        w.army.in_battle = false; w.army.retreating = true; CHECK(step(c, w).command.kind == CommandKind::None);
        w.army.retreating = false; w.army.can_accept_orders = false; CHECK(step(c, w).command.kind == CommandKind::None);
        w.army.can_accept_orders = true; move(step(c, w), 3);
        scenario("battle retreat and order permission gate commands");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); CHECK(step(c, w).status == Status::Waiting);
        w.enemies = {enemy(20, 3)}; CHECK(step(c, w).command.kind == CommandKind::None);
        ++w.day; move(step(c, w), 3); CHECK(step(c, w).command.kind == CommandKind::None);
        scenario("ordinary target selection runs once per game day");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); CHECK(step(c, w).status == Status::Waiting);
        w.paused = true; CHECK(step(c, w).status == Status::Paused);
        w.paused = false; CHECK(step(c, w).status == Status::Waiting);
        scenario("pause does not leave stale paused status after unpause");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); radius(c, w, 2);
        const auto saved = c.configuration(); Controller restored(w.army.key);
        CHECK(!restored.restore(saved, w, false)); CHECK(!restored.configuration().enabled);
        CHECK(restored.restore(saved, w, true)); CHECK(restored.configuration() == saved);
        CHECK(!restored.target()); w.enemies = {enemy(20, 3)}; move(step(restored, w), 3);
        scenario("verified save restores configuration and freshly selects target");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w));
        w.session_id = "campaign-1/load-2";
        CHECK(step(c, w).status == Status::SessionChanged); CHECK(!c.configuration().enabled);
        CHECK(c.enable(w)); w.complete = false;
        CHECK(step(c, w).status == Status::InvalidSnapshot); CHECK(!c.configuration().enabled);
        scenario("new load identity and incomplete snapshot both fail closed");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); step(c, w); --w.day;
        CHECK(step(c, w).status == Status::SessionChanged); CHECK(!c.configuration().enabled);
        CHECK(c.enable(w)); w.army.key.generation++;
        CHECK(step(c, w).status == Status::InvalidSnapshot);
        scenario("backward game date and reused army identity fail closed");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w)); w.enemies = {enemy(20, 3)};
        move(step(c, w), 3); w.army.destination = 3; w.army.movement_locked = true;
        CHECK(c.disable(w).command.kind == CommandKind::None); CHECK(!c.configuration().enabled);
        w.army.movement_locked = false; CHECK(step(c, w).command.kind == CommandKind::Stop);
        CHECK(step(c, w).command.kind == CommandKind::None);
        scenario("toggle cancellation deferred safely and emitted only once");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w));
        CHECK(c.begin_settings(w)); CHECK(!c.set_draft_radius(-1)); CHECK(!c.set_draft_radius(1000001));
        CHECK(c.set_draft_radius(0)); c.cancel_settings(); CHECK(c.configuration().radius == 5);
        radius(c, w, 0); CHECK((c.preview(w) == std::vector<ProvinceId>{1}));
        scenario("radius boundaries and cancelled draft");
    }
    {
        auto w = world(); Controller c(w.army.key); CHECK(c.enable(w));
        auto saved = c.configuration(); saved.center = 0; CHECK(!c.restore(saved, w, true));
        saved.center = 1; saved.radius = 1000001; CHECK(!c.restore(saved, w, true));
        w.range_edges[1].push_back(999); CHECK(!c.enable(w));
        scenario("corrupt persisted configuration and dangling graph edge rejected");
    }
    {
        auto w = world(); Controller a(w.army.key); Controller b({11, 1});
        auto wb = w; wb.army.key = {11, 1}; w.enemies = wb.enemies = {enemy(20, 3)};
        CHECK(a.enable(w)); CHECK(b.enable(wb)); move(step(a, w), 3); move(step(b, wb), 3);
        scenario("independent armies may select same target");
    }
    {
        auto w = world(); w.army.destination = 7; w.enemies = {enemy(20, 3)};
        Controller c(w.army.key); CHECK(c.enable(w));
        const auto command = c.tick(w); move(command, 3);
        CHECK(command.command.sequence != 0); CHECK(c.tick(w).status == Status::AwaitingCommand);
        CHECK(c.command_result(command.command.sequence, CommandOutcome::Rejected));
        CHECK(c.disable(w).command.kind == CommandKind::None);
        CHECK(c.tick(w).command.kind == CommandKind::None);
        scenario("rejected move never acquires ownership of existing player order");
    }
    {
        auto w = world(); w.enemies = {enemy(20, 3)}; Controller c(w.army.key); CHECK(c.enable(w));
        const auto command = c.tick(w);
        CHECK(c.command_result(command.command.sequence, CommandOutcome::Rejected));
        CHECK(c.tick(w).status == Status::CommandRejected);
        CHECK(c.tick(w).command.kind == CommandKind::None);
        ++w.day; const auto retry = c.tick(w); move(retry, 3);
        CHECK(retry.command.sequence > command.command.sequence);
        CHECK(c.command_result(retry.command.sequence, CommandOutcome::Accepted));
        scenario("rejected move retries on next game day with fresh command identity");
    }
    {
        auto w = world(); w.enemies = {enemy(20, 3)}; Controller c(w.army.key); CHECK(c.enable(w));
        move(step(c, w), 3); w.army.destination = 3;
        const auto stop = c.disable(w); CHECK(stop.command.kind == CommandKind::Stop);
        CHECK(c.command_result(stop.command.sequence, CommandOutcome::Rejected));
        CHECK(c.tick(w).command.kind == CommandKind::None);
        ++w.day; const auto retry = c.tick(w); CHECK(retry.command.kind == CommandKind::Stop);
        CHECK(retry.command.sequence > stop.command.sequence);
        CHECK(c.command_result(retry.command.sequence, CommandOutcome::Accepted));
        w.army.destination.reset(); CHECK(c.tick(w).command.kind == CommandKind::None);
        scenario("rejected stop is retained and retried until acknowledged");
    }
    {
        auto w = world(); w.enemies = {enemy(20, 3)}; Controller c(w.army.key); CHECK(c.enable(w));
        const auto old = c.tick(w); c.manual_command(); CHECK(c.enable(w));
        const auto current = c.tick(w);
        CHECK(current.command.sequence > old.command.sequence);
        CHECK(!c.command_result(old.command.sequence, CommandOutcome::Accepted));
        CHECK(c.has_pending_command());
        CHECK(c.command_result(current.command.sequence, CommandOutcome::Accepted));
        CHECK(!c.command_result(current.command.sequence, CommandOutcome::Rejected));
        scenario("stale and repeated command acknowledgements cannot alter newer task");
    }
    {
        auto w = world(); w.enemies = {enemy(20, 3)}; Controller c(w.army.key); CHECK(c.enable(w));
        const auto command = c.tick(w); CHECK(c.disable(w).status == Status::AwaitingCommand);
        CHECK(!c.configuration().enabled);
        CHECK(c.command_result(command.command.sequence, CommandOutcome::Accepted));
        w.army.destination = 3;
        const auto stop = c.tick(w); CHECK(stop.command.kind == CommandKind::Stop);
        CHECK(c.command_result(stop.command.sequence, CommandOutcome::Accepted));
        scenario("toggle off during pending move cancels it only after acceptance");
    }
    {
        auto w = world(); w.simulation_graph_allowed = false; w.enemies = {enemy(20, 3)};
        Controller c(w.army.key); CHECK(c.enable(w));
        CHECK(c.tick(w).status == Status::RoutesUnavailable);
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2, 3, 4, 5, 6}));
        CHECK(c.tick(w).command.kind == CommandKind::None);
        scenario("production previews geographic range but cannot move without native route evidence");
    }
    {
        auto w = world(); w.snapshot_id = 7; w.simulation_graph_allowed = false;
        w.exact_routes = ExactRoutes{7, {{2, {true, "actual-return-province-context", {{2, 0}, {1, 1}, {3, 5}, {4, 2}}}}}};
        Controller c(w.army.key); CHECK(c.enable(w)); radius(c, w, 3);
        w.army.province = 2; w.enemies = {enemy(20, 3), enemy(21, 4)};
        move(step(c, w), 4);
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2, 3, 4}));
        scenario("current-origin native route hops rank targets without requiring any center query");
    }
    {
        auto w = world(); w.snapshot_id = 9; w.simulation_graph_allowed = false;
        w.enemies = {enemy(20, 3)};
        w.exact_routes = ExactRoutes{9, {{1, {true, "fort-context", {{1, 0}, {2, 1}}}}}};
        Controller c(w.army.key); CHECK(c.enable(w)); radius(c, w, 2);
        CHECK(c.tick(w).command.kind == CommandKind::None);
        CHECK(c.target()->kind == TargetKind::Return);
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2, 3}));
        w.provinces[2].occupied_by_hostile = true; ++w.day;
        move(step(c, w), 2); CHECK(c.target()->kind == TargetKind::Recovery);
        scenario("fort-blocked enemy remains in geographical preview but reachable recovery is selected");
    }
    {
        auto w = world(); w.snapshot_id = 10; w.enemies = {enemy(20, 3)};
        w.exact_routes = ExactRoutes{9, {{1, {true, "old-context", {{1, 0}, {3, 2}}}}}};
        Controller c(w.army.key); CHECK(c.enable(w)); CHECK(c.tick(w).status == Status::RoutesUnavailable);
        w.exact_routes->snapshot_id = 10; w.exact_routes->origins[1].complete = false;
        CHECK(c.tick(w).status == Status::RoutesUnavailable);
        w.exact_routes->origins[1].complete = true; w.exact_routes->origins[1].path_context.clear();
        CHECK(c.tick(w).status == Status::RoutesUnavailable);
        w.exact_routes->origins[1].path_context = "verified-context"; move(step(c, w), 3);
        scenario("stale incomplete and context-free exact routes stay unavailable until verified");
    }
    {
        auto w = world(); w.simulation_graph_allowed = false; w.paused = true;
        Controller c(w.army.key); CHECK(c.enable(w)); CHECK(c.begin_settings(w));
        CHECK(c.set_draft_radius(2));
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2, 3}));
        CHECK(c.configuration().radius == 5); CHECK(c.tick(w).status == Status::Paused);
        CHECK(c.apply_settings()); w.paused = false;
        CHECK(c.tick(w).status == Status::RoutesUnavailable);
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2, 3}));
        scenario("paused draft and applied previews do not require current-army native routes");
    }
    {
        auto w = world(); w.simulation_graph_allowed = false; w.snapshot_id = 11;
        w.enemies = {enemy(20, 3), enemy(21, 4)};
        w.exact_routes = ExactRoutes{11, {{1, {true, "detour-context", {{1, 0}, {3, 7}, {4, 1}}}}}};
        Controller c(w.army.key); CHECK(c.enable(w)); radius(c, w, 2);
        move(step(c, w), 3);
        CHECK((c.preview(w) == std::vector<ProvinceId>{1, 2, 3}));
        scenario("geographic radius ignores native detour length and excludes out-of-range short routes");
    }
    std::cout << scenarios << " behavioral scenarios passed\n";
}
