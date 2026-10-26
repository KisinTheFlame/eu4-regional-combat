#include "core_bridge.h"
#include "combat_core.hpp"

#include <algorithm>
#include <limits>
#include <memory>
#include <mutex>
#include <new>

namespace {
using namespace regional_combat;
static_assert(sizeof(void*) == 8, "The host bridge ABI requires a 64-bit process.");
std::mutex mutex;
std::map<RcHandle, std::unique_ptr<Controller>> controllers;
RcHandle next_handle{};

template<class F> RcResult boundary(F&& fn) noexcept {
    try { std::lock_guard lock(mutex); return fn(); }
    catch (const std::bad_alloc&) { return RC_OUT_OF_MEMORY; }
    catch (...) { return RC_INTERNAL_ERROR; }
}
template<class T> RcResult header(const T* value) {
    if (!value) return RC_INVALID_ARGUMENT;
    return value->size == sizeof(T) && value->version == RC_ABI_VERSION ? RC_OK : RC_ABI_MISMATCH;
}
Controller* lookup(RcHandle handle) {
    const auto it = controllers.find(handle);
    return it == controllers.end() ? nullptr : it->second.get();
}
template<class T> bool array(const T* ptr, uint32_t count, uint32_t maximum) {
    return count <= maximum && (count == 0 || ptr != nullptr);
}
bool utf8(const char* ptr, uint32_t length, bool required) {
    if (!array(ptr, length, RC_MAX_TEXT_BYTES) || (required && length == 0)) return false;
    // Reject NUL, overlong sequences, surrogates, and values above Unicode's range.
    for (uint32_t i = 0; i < length;) {
        const auto first = static_cast<unsigned char>(ptr[i++]);
        if (first == 0) return false;
        if (first < 0x80) continue;
        uint32_t code{}, count{}, minimum{};
        if (first >= 0xc2 && first <= 0xdf) { code = first & 0x1f; count = 1; minimum = 0x80; }
        else if (first >= 0xe0 && first <= 0xef) { code = first & 0x0f; count = 2; minimum = 0x800; }
        else if (first >= 0xf0 && first <= 0xf4) { code = first & 7; count = 3; minimum = 0x10000; }
        else return false;
        if (count > length - i) return false;
        for (uint32_t j = 0; j < count; ++j) {
            const auto c = static_cast<unsigned char>(ptr[i++]);
            if ((c & 0xc0) != 0x80) return false;
            code = (code << 6) | (c & 0x3f);
        }
        if (code < minimum || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return false;
    }
    return true;
}
void decision(RcDecision& out, const Decision& value) {
    out = {sizeof(RcDecision), RC_ABI_VERSION, static_cast<uint32_t>(value.command.kind),
           value.command.destination.value_or(0), value.command.sequence,
           static_cast<uint32_t>(value.status), static_cast<uint32_t>(value.notification)};
}
RcResult convert(const RcWorld* input, WorldSnapshot& out) {
    if (const auto result = header(input); result != RC_OK) return result;
    const auto& w = *input;
    if ((w.flags & ~15u) || (w.army_flags & ~15u) || !w.snapshot_id ||
        !utf8(w.session_utf8, w.session_bytes, true) ||
        !utf8(w.route_context_utf8, w.route_context_bytes, false) ||
        !array(w.provinces, w.province_count, RC_MAX_PROVINCES) ||
        !array(w.range_edges, w.edge_count, RC_MAX_EDGES) ||
        !array(w.enemies, w.enemy_count, RC_MAX_ENEMIES) ||
        !array(w.routes, w.route_count, RC_MAX_PROVINCES)) return RC_INVALID_ARGUMENT;
    if (!(w.flags & RC_ROUTES_PRESENT) &&
        ((w.flags & RC_ROUTES_COMPLETE) || w.route_count || w.route_context_bytes || w.routes_snapshot_id))
        return RC_INVALID_ARGUMENT;
    out.session_id.assign(w.session_utf8, w.session_bytes);
    out.complete = (w.flags & RC_WORLD_COMPLETE) != 0;
    out.paused = (w.flags & RC_WORLD_PAUSED) != 0;
    out.snapshot_id = w.snapshot_id; out.day = w.day;
    out.army = {{w.army.id, w.army.generation}, w.province, {},
                (w.army_flags & RC_ARMY_IN_BATTLE) != 0, (w.army_flags & RC_ARMY_RETREATING) != 0,
                (w.army_flags & RC_ARMY_MOVEMENT_LOCKED) != 0, (w.army_flags & RC_ARMY_CAN_ACCEPT_ORDERS) != 0};
    if (w.destination) out.army.destination = w.destination;
    for (uint32_t i = 0; i < w.province_count; ++i) {
        const auto& p = w.provinces[i];
        if ((p.flags & ~3u) || !out.provinces.emplace(p.id, Province{p.id,
            (p.flags & RC_PROVINCE_OWNED) != 0, (p.flags & RC_PROVINCE_HOSTILE_OCCUPATION) != 0}).second)
            return RC_INVALID_WORLD;
    }
    for (uint32_t i = 0; i < w.edge_count; ++i)
        out.range_edges[w.range_edges[i].from].push_back(w.range_edges[i].to);
    out.enemies.reserve(w.enemy_count);
    for (uint32_t i = 0; i < w.enemy_count; ++i) {
        const auto& e = w.enemies[i];
        if (e.flags & ~3u) return RC_INVALID_WORLD;
        out.enemies.push_back({{e.key.id, e.key.generation}, e.province,
                              (e.flags & RC_ENEMY_VISIBLE) != 0, (e.flags & RC_ENEMY_ATTACKABLE) != 0});
    }
    if (w.flags & RC_ROUTES_PRESENT) {
        RouteDistances routes;
        routes.complete = (w.flags & RC_ROUTES_COMPLETE) != 0;
        if (w.route_context_bytes) routes.path_context.assign(w.route_context_utf8, w.route_context_bytes);
        for (uint32_t i = 0; i < w.route_count; ++i)
            if (!routes.steps.emplace(w.routes[i].province, w.routes[i].hops).second) return RC_INVALID_WORLD;
        out.exact_routes = ExactRoutes{w.routes_snapshot_id, {{w.province, std::move(routes)}}};
    }
    return RC_OK;
}
RcResult world_for(Controller& controller, const RcWorld* input, WorldSnapshot& out) {
    const auto result = convert(input, out);
    if (result == RC_INVALID_WORLD) { controller.manual_command(); return result; }
    if (result != RC_OK) return result;
    Controller validator(controller.configuration().army);
    if (!validator.enable(out)) { controller.manual_command(); return RC_INVALID_WORLD; }
    return RC_OK;
}
static_assert(static_cast<uint32_t>(Status::RoutesUnavailable) == RC_ROUTES_UNAVAILABLE);
static_assert(static_cast<uint32_t>(CommandKind::Stop) == RC_COMMAND_STOP);
static_assert(static_cast<uint32_t>(Notification::DisabledAfterDefeat) == RC_DISABLED_AFTER_DEFEAT);
} // namespace

RcResult rc_create(const RcCreate* input, RcHandle* output) {
    return boundary([&]() -> RcResult {
        if (!output) return RC_INVALID_ARGUMENT;
        *output = 0;
        if (const auto r = header(input); r != RC_OK) return r;
        if (!input->army.id) return RC_INVALID_ARGUMENT;
        if (next_handle == std::numeric_limits<RcHandle>::max()) return RC_INTERNAL_ERROR;
        auto value = std::make_unique<Controller>(ArmyKey{input->army.id, input->army.generation});
        const auto handle = ++next_handle;
        controllers.emplace(handle, std::move(value)); *output = handle;
        return RC_OK;
    });
}
RcResult rc_destroy(RcHandle handle) {
    return boundary([&]() -> RcResult { return controllers.erase(handle) ? RC_OK : RC_INVALID_HANDLE; });
}
RcResult rc_world(RcHandle handle, uint32_t operation, const RcWorld* input, RcDecision* output) {
    return boundary([&]() -> RcResult {
        if (const auto r = header(output); r != RC_OK) return r;
        decision(*output, {});
        if (operation < RC_ENABLE || operation > RC_BEGIN_SETTINGS) return RC_INVALID_ARGUMENT;
        auto* c = lookup(handle); if (!c) return RC_INVALID_HANDLE;
        WorldSnapshot w;
        if (const auto r = world_for(*c, input, w); r != RC_OK) return r;
        if (operation == RC_ENABLE) {
            if (!c->enable(w)) return RC_REJECTED;
            decision(*output, {{}, c->status()});
        } else if (operation == RC_DISABLE) decision(*output, c->disable(w));
        else if (operation == RC_TICK) decision(*output, c->tick(w));
        else {
            if (!c->begin_settings(w)) return RC_REJECTED;
            decision(*output, {{}, c->status()});
        }
        return RC_OK;
    });
}
RcResult rc_ack(RcHandle handle, uint64_t sequence, uint32_t outcome) {
    return boundary([&]() -> RcResult {
        auto* c = lookup(handle); if (!c) return RC_INVALID_HANDLE;
        if (!sequence || (outcome != RC_ACCEPTED && outcome != RC_COMMAND_REJECTED)) return RC_INVALID_ARGUMENT;
        return c->command_result(sequence, outcome == RC_ACCEPTED ? CommandOutcome::Accepted : CommandOutcome::Rejected)
            ? RC_OK : RC_REJECTED;
    });
}
RcResult rc_bind_configuration(RcHandle handle, const RcWorld* input, const RcConfiguration* saved) {
    return boundary([&]() -> RcResult {
        if (const auto r = header(saved); r != RC_OK) return r;
        if (saved->enabled > 1 || saved->radius < 0 || saved->radius > 1000000 ||
            (saved->enabled && !saved->center)) return RC_INVALID_ARGUMENT;
        auto* c = lookup(handle); if (!c) return RC_INVALID_HANDLE;
        WorldSnapshot w;
        if (const auto r = world_for(*c, input, w); r != RC_OK) return r;
        Configuration config{{saved->army.id, saved->army.generation}, saved->center,
                             saved->radius, saved->enabled != 0};
        return c->restore(config, w, true) ? RC_OK : RC_REJECTED;
    });
}
RcResult rc_settings(RcHandle handle, uint32_t operation, int32_t radius) {
    return boundary([&]() -> RcResult {
        auto* c = lookup(handle); if (!c) return RC_INVALID_HANDLE;
        if (operation == RC_SET_DRAFT_RADIUS) return c->set_draft_radius(radius) ? RC_OK : RC_REJECTED;
        if (operation == RC_APPLY_SETTINGS) return c->apply_settings() ? RC_OK : RC_REJECTED;
        if (operation == RC_CANCEL_SETTINGS) { c->cancel_settings(); return RC_OK; }
        return RC_INVALID_ARGUMENT;
    });
}
RcResult rc_preview(RcHandle handle, const RcWorld* input, uint32_t* buffer, uint32_t capacity, uint32_t* needed) {
    return boundary([&]() -> RcResult {
        if (!needed) return RC_INVALID_ARGUMENT;
        *needed = 0;
        if (!array(buffer, capacity, RC_MAX_PROVINCES)) return RC_INVALID_ARGUMENT;
        auto* c = lookup(handle); if (!c) return RC_INVALID_HANDLE;
        WorldSnapshot w;
        if (const auto r = world_for(*c, input, w); r != RC_OK) return r;
        const auto values = c->preview(w);
        *needed = static_cast<uint32_t>(values.size());
        if (capacity < values.size()) return RC_BUFFER_TOO_SMALL;
        if (!values.empty()) std::copy(values.begin(), values.end(), buffer);
        return RC_OK;
    });
}
RcResult rc_preview_from(RcHandle handle, const RcWorld* input, uint32_t center, int32_t radius,
                         uint32_t* buffer, uint32_t capacity, uint32_t* needed) {
    return boundary([&]() -> RcResult {
        if (!needed) return RC_INVALID_ARGUMENT;
        *needed = 0;
        if (!center || radius < 0 || radius > 1000000 ||
            !array(buffer, capacity, RC_MAX_PROVINCES)) return RC_INVALID_ARGUMENT;
        const auto* c = lookup(handle); if (!c) return RC_INVALID_HANDLE;
        WorldSnapshot w;
        if (const auto r = convert(input, w); r != RC_OK) return r;
        Controller validator(c->configuration().army);
        if (!validator.enable(w) || !w.provinces.contains(center)) return RC_INVALID_WORLD;
        const auto values = c->preview_from(w, center, radius);
        *needed = static_cast<uint32_t>(values.size());
        if (capacity < values.size()) return RC_BUFFER_TOO_SMALL;
        if (!values.empty()) std::copy(values.begin(), values.end(), buffer);
        return RC_OK;
    });
}
RcResult rc_event(RcHandle handle, uint32_t event, RcDecision* output) {
    return boundary([&]() -> RcResult {
        if (const auto r = header(output); r != RC_OK) return r;
        decision(*output, {});
        auto* c = lookup(handle); if (!c) return RC_INVALID_HANDLE;
        if (event == RC_DEFEATED) decision(*output, c->defeated());
        else if (event == RC_MANUAL_COMMAND) c->manual_command();
        else return RC_INVALID_ARGUMENT;
        return RC_OK;
    });
}
RcResult rc_configuration(RcHandle handle, RcConfiguration* output) {
    return boundary([&]() -> RcResult {
        if (const auto r = header(output); r != RC_OK) return r;
        auto* c = lookup(handle); if (!c) return RC_INVALID_HANDLE;
        const auto& config = c->configuration();
        *output = {sizeof(RcConfiguration), RC_ABI_VERSION, {config.army.id, config.army.generation},
                   config.center, config.radius, config.enabled ? 1u : 0u, static_cast<uint32_t>(c->status())};
        return RC_OK;
    });
}
