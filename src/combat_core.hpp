#pragma once

#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <vector>

namespace regional_combat {

using ProvinceId = std::uint32_t;
struct ArmyKey {
    std::uint64_t id{};
    std::uint64_t generation{}; // Adapter must distinguish reused runtime IDs.
    bool operator==(const ArmyKey&) const = default;
};

struct Configuration {
    ArmyKey army;
    ProvinceId center{};
    std::int32_t radius{5}; // 0..1,000,000; high ceiling is a corruption guard.
    bool enabled{};
    bool operator==(const Configuration&) const = default;
};

struct Province {
    ProvinceId id{};
    bool owned_by_player{};
    bool occupied_by_hostile{};
};
struct Enemy {
    ArmyKey key;
    ProvinceId province{};
    bool visible{};
    bool legally_attackable{};
};
struct ArmyView {
    ArmyKey key;
    ProvinceId province{};
    std::optional<ProvinceId> destination;
    bool in_battle{};
    bool retreating{};
    bool movement_locked{};
    bool can_accept_orders{true};
};

struct RouteDistances {
    // Missing targets mean unreachable ONLY when this origin query is complete.
    bool complete{};
    std::string path_context; // Actual army's native movement/return-province context.
    // Hop counts of the native-selected legal routes, used for target ranking.
    // Native weighted pathfinding does NOT guarantee minimum-hop routes.
    std::map<ProvinceId, int> steps;
};
struct ExactRoutes {
    std::uint64_t snapshot_id{};
    // Only the actual army origin is required. Never query a hypothetical center.
    std::map<ProvinceId, RouteDistances> origins;
};

// One snapshot per controlled army. Range/preview use geographical LAND/strait
// edges with applicable access rights, ignoring forts and movement history.
// Production movement additionally requires exact_routes from native legal path
// queries at the army's ACTUAL origin, preserving fort/return-province context.
// Exact denotes legal reachability, not optimality of its distance metric.
// Range requires no native center query or hypothetical army context. No transport
// edges in either model. A production adapter must verify native route queries.
// session_id must change on campaign/load transitions, even when the game date
// repeats. Adapter calls manual_command/defeated BEFORE passing subsequent ticks.
struct WorldSnapshot {
    std::string session_id;
    bool complete{};
    bool paused{};
    std::int64_t day{};
    ArmyView army;
    std::map<ProvinceId, Province> provinces;
    std::map<ProvinceId, std::vector<ProvinceId>> range_edges;
    std::vector<Enemy> enemies;
    std::uint64_t snapshot_id{};
    std::optional<ExactRoutes> exact_routes;
    bool simulation_graph_allowed{}; // Test-only fallback: range edges also model movement.
};

enum class CommandKind { None, Move, Stop };
struct Command {
    CommandKind kind{CommandKind::None};
    std::optional<ProvinceId> destination;
    std::uint64_t sequence{}; // Nonzero command identity; acknowledge exactly once.
};
enum class CommandOutcome { Accepted, Rejected };
enum class Status {
    Disabled, Waiting, Attacking, Recovering, Returning, CannotReturn,
    OrdersBlocked, Paused, InvalidSnapshot, SessionChanged,
    AwaitingCommand, CommandRejected, RoutesUnavailable
};
enum class Notification { None, DisabledAfterDefeat };
struct Decision {
    Command command;
    Status status{Status::Disabled};
    Notification notification{Notification::None};
};
enum class TargetKind { Enemy, Recovery, Return };
struct Target {
    TargetKind kind;
    ProvinceId province;
    std::optional<ArmyKey> enemy;
};

class Controller {
public:
    explicit Controller(ArmyKey army);
    const Configuration& configuration() const noexcept { return config_; }
    const std::string& session_id() const noexcept { return session_; }
    const std::optional<Target>& target() const noexcept { return target_; }
    Status status() const noexcept { return status_; }
    bool has_pending_command() const noexcept { return pending_command_.has_value(); }

    bool enable(const WorldSnapshot& world);
    // A user toggle cancels only this controller's outstanding order. If movement
    // is locked, cancellation is deferred until a valid, unlocked tick.
    Decision disable(const WorldSnapshot& world);
    // Never emit Stop here: the player's new order must remain authoritative.
    void manual_command();
    Decision defeated();
    Controller split_off(ArmyKey new_army) const;
    void merge_from(Controller& consumed); // This object is the selected primary.

    // The caller MUST verify exact save identity, not filename/mtime alone.
    // Rebinds a persisted army identity into this already-resolved live controller.
    // Targets are always discarded; no stale order is restored.
    bool restore(const Configuration& saved, const WorldSnapshot& world,
                 bool verified_save_identity);

    bool begin_settings(const WorldSnapshot& world);
    bool set_draft_radius(int radius);
    std::optional<int> draft_radius() const noexcept { return draft_radius_; }
    std::vector<ProvinceId> preview(const WorldSnapshot& world) const;
    // Pure geographic query: preserves the real army origin and controller state.
    std::vector<ProvinceId> preview_from(const WorldSnapshot& world,
                                       ProvinceId center, int radius) const;
    bool apply_settings();
    void cancel_settings();

    // At most one ordinary decision per game day. Applied settings and deferred
    // cancellation may be processed on that same day; paused ticks issue no orders.
    Decision tick(const WorldSnapshot& world);
    // Accepted means the native command was actually accepted, NOT merely queued
    // by the adapter. Until feedback arrives, no subsequent command is emitted.
    // Rejected commands retry no earlier than the next game day. A fresh exact
    // route query must remove a newly unreachable target before that retry.
    // Manual takeover/defeat/load invalidates pending feedback. Adapter dispatch
    // must also discard its own queued commands when those lifecycle events occur.
    bool command_result(std::uint64_t sequence, CommandOutcome outcome);

private:
    Configuration config_;
    std::string session_;
    std::optional<Target> target_;
    std::optional<std::int64_t> last_day_;
    std::optional<int> draft_radius_;
    std::optional<ProvinceId> draft_center_;
    std::string draft_session_;
    Status status_{Status::Disabled};
    bool dirty_{};
    bool owns_order_{};
    bool pending_stop_{};
    bool deferred_decision_{};
    std::uint64_t next_sequence_{};
    std::optional<Command> pending_command_;
    std::optional<std::int64_t> command_day_;
    std::optional<std::int64_t> rejected_day_;
    Status pending_status_{Status::Disabled};

    bool valid(const WorldSnapshot& world) const;
    void clear();
    Decision result(Command command = {}) const;
    Decision issue(Command command, std::int64_t day);
};

} // namespace regional_combat
