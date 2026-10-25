#include "combat_core.hpp"

#include <algorithm>
#include <limits>
#include <queue>
#include <set>
#include <tuple>

namespace regional_combat {
namespace {
using Distances = std::map<ProvinceId, int>;

Distances range_distances(const WorldSnapshot& world, ProvinceId origin,
                    int limit = std::numeric_limits<int>::max()) {
    Distances result;
    if (!world.provinces.contains(origin)) return result;
    std::queue<ProvinceId> queue;
    result.emplace(origin, 0);
    queue.push(origin);
    while (!queue.empty()) {
        const auto province = queue.front();
        queue.pop();
        const auto distance = result.at(province);
        if (distance >= limit) continue;
        const auto edges = world.range_edges.find(province);
        if (edges == world.range_edges.end()) continue;
        for (auto adjacent : edges->second) {
            if (result.emplace(adjacent, distance + 1).second) queue.push(adjacent);
        }
    }
    return result;
}

std::optional<Distances> reachable_distances(const WorldSnapshot& world) {
    const auto origin = world.army.province;
    if (world.exact_routes) {
        if (!world.snapshot_id || world.exact_routes->snapshot_id != world.snapshot_id) return {};
        const auto found = world.exact_routes->origins.find(origin);
        if (found == world.exact_routes->origins.end() || !found->second.complete ||
            found->second.path_context.empty()) return {};
        return found->second.steps;
    }
    if (world.simulation_graph_allowed) return range_distances(world, origin);
    return {};
}

bool orders_blocked(const WorldSnapshot& world) {
    return !world.army.can_accept_orders || world.army.in_battle ||
           world.army.retreating || world.army.movement_locked;
}

bool radius_valid(int radius) { return radius >= 0 && radius <= 1000000; }
} // namespace

Controller::Controller(ArmyKey army) { config_.army = army; }

bool Controller::valid(const WorldSnapshot& world) const {
    if (!world.complete || world.session_id.empty() || config_.army.id == 0 ||
        world.army.key != config_.army || !world.provinces.contains(world.army.province))
        return false;
    if (world.army.destination && !world.provinces.contains(*world.army.destination))
        return false;
    for (const auto& [id, province] : world.provinces)
        if (id == 0 || id != province.id) return false;
    for (const auto& [from, neighbors] : world.range_edges) {
        if (!world.provinces.contains(from)) return false;
        for (auto to : neighbors) if (!world.provinces.contains(to)) return false;
    }
    std::set<std::pair<std::uint64_t, std::uint64_t>> seen;
    for (const auto& enemy : world.enemies) {
        if (!enemy.visible) continue; // Do not use hidden positions, even for validation.
        if (enemy.key.id == 0 || !world.provinces.contains(enemy.province) ||
            !seen.emplace(enemy.key.id, enemy.key.generation).second)
            return false;
    }
    if (world.exact_routes) {
        for (const auto& [origin, routes] : world.exact_routes->origins) {
            if (!world.provinces.contains(origin)) return false;
            if (routes.complete && (!routes.steps.contains(origin) || routes.steps.at(origin) != 0)) return false;
            for (const auto& [province, steps] : routes.steps)
                if (!world.provinces.contains(province) || steps < 0 || (province != origin && steps == 0)) return false;
        }
    }
    return true;
}

void Controller::clear() {
    config_.enabled = false;
    target_.reset();
    last_day_.reset();
    dirty_ = owns_order_ = pending_stop_ = deferred_decision_ = false;
    pending_command_.reset(); command_day_.reset(); rejected_day_.reset();
    status_ = Status::Disabled;
}

Decision Controller::result(Command command) const { return {command, status_}; }

Decision Controller::issue(Command command, std::int64_t day) {
    command.sequence = ++next_sequence_;
    pending_command_ = command;
    command_day_ = day;
    pending_status_ = status_;
    return result(command);
}

bool Controller::command_result(std::uint64_t sequence, CommandOutcome outcome) {
    if (!pending_command_ || !sequence || pending_command_->sequence != sequence) return false;
    const auto command = *pending_command_;
    pending_command_.reset();
    if (outcome == CommandOutcome::Rejected) {
        rejected_day_ = command_day_;
        if (command.kind == CommandKind::Stop) pending_stop_ = true;
        status_ = Status::CommandRejected;
        return true;
    }
    rejected_day_.reset();
    if (command.kind == CommandKind::Move) {
        owns_order_ = true;
        if (!config_.enabled) pending_stop_ = true;
    } else if (command.kind == CommandKind::Stop) {
        owns_order_ = false;
        pending_stop_ = false;
    }
    status_ = config_.enabled ? pending_status_ : Status::Disabled;
    return true;
}

bool Controller::enable(const WorldSnapshot& world) {
    clear();
    cancel_settings();
    if (!valid(world)) { status_ = Status::InvalidSnapshot; return false; }
    session_ = world.session_id;
    config_.center = world.army.province;
    config_.enabled = true;
    dirty_ = true;
    status_ = Status::Waiting;
    return true;
}

Decision Controller::disable(const WorldSnapshot& world) {
    if (!valid(world)) { clear(); status_ = Status::InvalidSnapshot; return result(); }
    if (session_ != world.session_id) { clear(); status_ = Status::SessionChanged; return result(); }
    config_.enabled = false;
    target_.reset();
    status_ = Status::Disabled;
    if (pending_command_) { status_ = Status::AwaitingCommand; return result(); }
    pending_stop_ = owns_order_ && world.army.destination.has_value();
    if (!pending_stop_ || world.paused || orders_blocked(world) || rejected_day_ == world.day) return result();
    return issue({CommandKind::Stop, {}}, world.day);
}

void Controller::manual_command() { clear(); }

Decision Controller::defeated() {
    const bool notify = config_.enabled;
    clear();
    Decision decision = result();
    if (notify) decision.notification = Notification::DisabledAfterDefeat;
    return decision;
}

Controller Controller::split_off(ArmyKey new_army) const { return Controller(new_army); }

void Controller::merge_from(Controller& consumed) {
    if (&consumed == this) return;
    consumed.manual_command();
    target_.reset();
    dirty_ = config_.enabled;
}

bool Controller::restore(const Configuration& saved, const WorldSnapshot& world,
                         bool verified_save_identity) {
    clear();
    cancel_settings();
    if (!verified_save_identity || saved.army != config_.army ||
        !radius_valid(saved.radius) || !valid(world) ||
        (saved.enabled && !world.provinces.contains(saved.center)))
        return false;
    config_ = saved;
    session_ = world.session_id;
    dirty_ = config_.enabled;
    status_ = config_.enabled ? Status::Waiting : Status::Disabled;
    return true;
}

bool Controller::begin_settings(const WorldSnapshot& world) {
    if (!valid(world) || (config_.enabled && world.session_id != session_)) return false;
    draft_radius_ = config_.radius;
    draft_center_ = config_.enabled ? config_.center : world.army.province;
    draft_session_ = world.session_id;
    return true;
}

bool Controller::set_draft_radius(int radius) {
    if (!draft_radius_ || !radius_valid(radius)) return false;
    draft_radius_ = radius;
    return true;
}

std::vector<ProvinceId> Controller::preview(const WorldSnapshot& world) const {
    if (!valid(world) || (config_.enabled && world.session_id != session_) ||
        (draft_radius_ && draft_session_ != world.session_id)) return {};
    if (!config_.enabled && !draft_radius_) return {};
    const auto center = draft_center_.value_or(config_.center);
    const auto radius = draft_radius_.value_or(config_.radius);
    return preview_from(world, center, radius);
}

std::vector<ProvinceId> Controller::preview_from(const WorldSnapshot& world,
                                               ProvinceId center, int radius) const {
    if (!valid(world) || !radius_valid(radius) || !world.provinces.contains(center)) return {};
    std::vector<ProvinceId> provinces;
    const auto range = range_distances(world, center, radius);
    for (const auto& [province, distance] : range) {
        (void)distance;
        provinces.push_back(province);
    }
    return provinces;
}

bool Controller::apply_settings() {
    if (!draft_radius_) return false;
    config_.radius = *draft_radius_;
    dirty_ = true;
    cancel_settings();
    return true;
}

void Controller::cancel_settings() {
    draft_radius_.reset(); draft_center_.reset(); draft_session_.clear();
}

Decision Controller::tick(const WorldSnapshot& world) {
    if (!valid(world)) { clear(); status_ = Status::InvalidSnapshot; return result(); }
    if ((!session_.empty() && world.session_id != session_) ||
        (last_day_ && world.day < *last_day_)) {
        clear(); status_ = Status::SessionChanged; return result();
    }
    if (pending_command_) { status_ = Status::AwaitingCommand; return result(); }
    if (rejected_day_ == world.day) { status_ = Status::CommandRejected; return result(); }
    if (pending_stop_ && !world.paused && !orders_blocked(world)) {
        if (world.army.destination) return issue({CommandKind::Stop, {}}, world.day);
        pending_stop_ = owns_order_ = false;
    }
    if (!config_.enabled) {
        status_ = Status::Disabled;
        return result();
    }
    if (!world.provinces.contains(config_.center)) {
        clear(); status_ = Status::InvalidSnapshot; return result();
    }
    if (world.paused) { auto decision = result(); decision.status = Status::Paused; return decision; }
    if (last_day_ && world.day == *last_day_ && !dirty_ && !deferred_decision_)
        return result();
    if (orders_blocked(world)) {
        status_ = Status::OrdersBlocked;
        deferred_decision_ = true;
        return result();
    }
    last_day_ = world.day;
    dirty_ = deferred_decision_ = false;
    const auto range = range_distances(world, config_.center, config_.radius);
    const auto reachable_result = reachable_distances(world);
    if (!reachable_result) {
        status_ = Status::RoutesUnavailable;
        dirty_ = true; // A fresh exact query may arrive during the same game day.
        return result();
    }
    const auto& reachable = *reachable_result;
    const auto allowed = [&](ProvinceId province) {
        return range.contains(province) && reachable.contains(province);
    };

    // Preserve valid work, even if a new enemy appears during a recovery siege.
    bool keep = false;
    if (target_ && target_->kind == TargetKind::Enemy) {
        for (const auto& enemy : world.enemies) {
            if (target_->enemy == enemy.key && enemy.visible &&
                enemy.legally_attackable && allowed(enemy.province)) {
                target_->province = enemy.province;
                keep = true;
                break;
            }
        }
    } else if (target_ && target_->kind == TargetKind::Recovery) {
        const auto found = world.provinces.find(target_->province);
        keep = found != world.provinces.end() && found->second.owned_by_player &&
               found->second.occupied_by_hostile && allowed(target_->province);
    }
    if (!keep) {
        target_.reset();
        std::optional<std::tuple<int, ProvinceId, std::uint64_t, std::uint64_t>> best;
        for (const auto& enemy : world.enemies) {
            if (!enemy.visible || !enemy.legally_attackable || !allowed(enemy.province)) continue;
            const auto rank = std::tuple{reachable.at(enemy.province), enemy.province,
                                         enemy.key.id, enemy.key.generation};
            if (!best || rank < *best) {
                best = rank;
                target_ = Target{TargetKind::Enemy, enemy.province, enemy.key};
            }
        }
        if (!target_) {
            std::optional<std::pair<int, ProvinceId>> nearest;
            for (const auto& [id, province] : world.provinces) {
                if (!province.owned_by_player || !province.occupied_by_hostile || !allowed(id)) continue;
                const auto rank = std::pair{reachable.at(id), id};
                if (!nearest || rank < *nearest) {
                    nearest = rank;
                    target_ = Target{TargetKind::Recovery, id, {}};
                }
            }
        }
        if (!target_ && reachable.contains(config_.center))
            target_ = Target{TargetKind::Return, config_.center, {}};
    }

    if (!target_) status_ = Status::CannotReturn;
    else if (target_->kind == TargetKind::Enemy) status_ = Status::Attacking;
    else if (target_->kind == TargetKind::Recovery) status_ = Status::Recovering;
    else status_ = world.army.province == config_.center ? Status::Waiting : Status::Returning;

    if (target_ && target_->province != world.army.province) {
        if (world.army.destination == target_->province) return result();
        return issue({CommandKind::Move, target_->province}, world.day);
    }
    const bool stop = owns_order_ && world.army.destination.has_value();
    if (stop) { pending_stop_ = true; return issue({CommandKind::Stop, {}}, world.day); }
    owns_order_ = false;
    return result();
}

} // namespace regional_combat
