#define RC_BRIDGE_DYNAMIC
#include "../src/core_bridge.h"
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <iostream>

namespace {
#define CHECK(expression) do { if (!(expression)) { \
    std::cerr << "CHECK failed at " << __LINE__ << ": " #expression "\n"; std::exit(1); } } while (false)
template<class T> T load(HMODULE module, const char* name) {
    const auto address = GetProcAddress(module, name); CHECK(address);
    T result{}; static_assert(sizeof(result) == sizeof(address));
    std::memcpy(&result, &address, sizeof(result)); return result;
}
struct Api {
    decltype(&rc_create) create;
    decltype(&rc_destroy) destroy;
    decltype(&rc_world) world;
    decltype(&rc_ack) ack;
    decltype(&rc_settings) settings;
    decltype(&rc_preview) preview;
    decltype(&rc_event) event;
    decltype(&rc_configuration) configuration;
    explicit Api(HMODULE module) :
        create(load<decltype(create)>(module, "rc_create")),
        destroy(load<decltype(destroy)>(module, "rc_destroy")),
        world(load<decltype(world)>(module, "rc_world")),
        ack(load<decltype(ack)>(module, "rc_ack")),
        settings(load<decltype(settings)>(module, "rc_settings")),
        preview(load<decltype(preview)>(module, "rc_preview")),
        event(load<decltype(event)>(module, "rc_event")),
        configuration(load<decltype(configuration)>(module, "rc_configuration")) {}
};
RcDecision decision() { RcDecision d{}; d.size = sizeof(d); d.version = RC_ABI_VERSION; return d; }
RcConfiguration config() { RcConfiguration c{}; c.size = sizeof(c); c.version = RC_ABI_VERSION; return c; }
int scenarios{};
void pass(const char* name) { ++scenarios; std::cout << "PASS " << name << '\n'; }
}

int main(int argc, char** argv) {
    // Pass an absolute DLL path, or place core_bridge.dll beside this test exe.
    wchar_t executable[32768]{};
    CHECK(GetModuleFileNameW(nullptr, executable, 32768));
    const auto path = argc > 1 ? std::filesystem::absolute(argv[1])
                              : std::filesystem::path(executable).parent_path() / L"core_bridge.dll";
    const auto module = LoadLibraryExW(path.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    CHECK(module); const Api api(module);
    RcCreate create{sizeof(RcCreate), RC_ABI_VERSION, {10, 2}};
    RcHandle handle{};
    CHECK(api.create(nullptr, &handle) == RC_INVALID_ARGUMENT);
    ++create.version; CHECK(api.create(&create, &handle) == RC_ABI_MISMATCH); CHECK(!handle);
    --create.version; CHECK(api.create(&create, &handle) == RC_OK); CHECK(handle);
    CHECK(api.destroy(0) == RC_INVALID_HANDLE);
    pass("dynamic exports and ABI-version/opaque-handle validation");

    RcProvince provinces[]{{1, RC_PROVINCE_OWNED}, {2, RC_PROVINCE_OWNED | RC_PROVINCE_HOSTILE_OCCUPATION},
                           {3, RC_PROVINCE_OWNED}, {4, RC_PROVINCE_OWNED}};
    RcEdge edges[]{{1, 2}, {2, 1}, {2, 3}, {3, 2}, {3, 4}, {4, 3}};
    RcEnemy enemies[]{{{20, 1}, 3, RC_ENEMY_VISIBLE | RC_ENEMY_ATTACKABLE}};
    RcRoute routes[]{{1, 0}, {2, 1}};
    RcWorld w{};
    w.size = sizeof(w); w.version = RC_ABI_VERSION; w.session_utf8 = "test-load-1"; w.session_bytes = 11;
    w.flags = RC_WORLD_COMPLETE; w.snapshot_id = 1; w.day = 100; w.army = create.army;
    w.province = 1; w.army_flags = RC_ARMY_CAN_ACCEPT_ORDERS;
    w.provinces = provinces; w.province_count = 4; w.range_edges = edges; w.edge_count = 6;
    w.enemies = enemies; w.enemy_count = 1;
    auto d = decision();
    CHECK(api.world(handle, RC_ENABLE, &w, &d) == RC_OK);
    CHECK(api.world(handle, RC_TICK, &w, &d) == RC_OK); CHECK(d.status == RC_ROUTES_UNAVAILABLE);
    uint32_t needed{}; uint32_t buffer[]{99, 99, 99, 99};
    CHECK(api.preview(handle, &w, nullptr, 0, &needed) == RC_BUFFER_TOO_SMALL); CHECK(needed == 4);
    CHECK(api.preview(handle, &w, buffer, 2, &needed) == RC_BUFFER_TOO_SMALL); CHECK(buffer[0] == 99);
    CHECK(api.preview(handle, &w, buffer, 4, &needed) == RC_OK); CHECK(buffer[3] == 4);
    pass("geographic preview works without native routes and never partially writes short buffers");

    w.flags |= RC_ROUTES_PRESENT | RC_ROUTES_COMPLETE;
    w.routes = routes; w.route_count = 2; w.route_context_utf8 = "fort"; w.route_context_bytes = 4;
    w.routes_snapshot_id = w.snapshot_id;
    CHECK(api.world(handle, RC_TICK, &w, &d) == RC_OK);
    CHECK(d.command == RC_COMMAND_MOVE && d.destination == 2 && d.status == RC_RECOVERING);
    const auto first_sequence = d.sequence;
    CHECK(api.world(handle, RC_TICK, &w, &d) == RC_OK); CHECK(d.status == RC_AWAITING_COMMAND);
    CHECK(api.ack(handle, first_sequence, RC_COMMAND_REJECTED) == RC_OK);
    CHECK(api.world(handle, RC_TICK, &w, &d) == RC_OK); CHECK(d.status == RC_COMMAND_REJECTED_STATUS);
    ++w.day;
    CHECK(api.world(handle, RC_TICK, &w, &d) == RC_OK); CHECK(d.command == RC_COMMAND_MOVE);
    CHECK(d.sequence > first_sequence);
    CHECK(api.ack(handle, first_sequence, RC_ACCEPTED) == RC_REJECTED);
    CHECK(api.ack(handle, d.sequence, RC_ACCEPTED) == RC_OK);
    CHECK(api.preview(handle, &w, buffer, 4, &needed) == RC_OK); CHECK(buffer[2] == 3);
    pass("fort-blocked enemy skipped, move rejection retried daily, stale ack rejected");

    w.destination = 2; w.flags |= RC_WORLD_PAUSED;
    CHECK(api.world(handle, RC_BEGIN_SETTINGS, &w, &d) == RC_OK);
    CHECK(api.settings(handle, RC_SET_DRAFT_RADIUS, 0) == RC_OK);
    CHECK(api.preview(handle, &w, buffer, 4, &needed) == RC_OK); CHECK(needed == 1);
    auto configuration = config(); CHECK(api.configuration(handle, &configuration) == RC_OK);
    CHECK(configuration.radius == 5);
    CHECK(api.settings(handle, RC_APPLY_SETTINGS, 0) == RC_OK);
    CHECK(api.configuration(handle, &configuration) == RC_OK); CHECK(configuration.radius == 0);
    CHECK(api.world(handle, RC_TICK, &w, &d) == RC_OK); CHECK(d.command == RC_COMMAND_NONE);
    w.flags &= ~static_cast<uint32_t>(RC_WORLD_PAUSED);
    CHECK(api.world(handle, RC_TICK, &w, &d) == RC_OK); CHECK(d.command == RC_COMMAND_STOP);
    CHECK(api.ack(handle, d.sequence, RC_ACCEPTED) == RC_OK);
    pass("paused draft preview applies atomically then issues acknowledged stop");

    CHECK(api.event(handle, RC_DEFEATED, &d) == RC_OK); CHECK(d.notification == RC_DISABLED_AFTER_DEFEAT);
    CHECK(api.event(handle, RC_DEFEATED, &d) == RC_OK); CHECK(d.notification == RC_NOTIFICATION_NONE);
    CHECK(api.world(handle, RC_ENABLE, &w, &d) == RC_OK);
    CHECK(api.event(handle, RC_MANUAL_COMMAND, &d) == RC_OK);
    CHECK(api.configuration(handle, &configuration) == RC_OK); CHECK(!configuration.enabled);
    pass("manual takeover and defeat lifecycle cross ABI without leaking orders");

    ++w.snapshot_id; // Actual-world evidence advanced; route evidence did not.
    CHECK(api.world(handle, RC_ENABLE, &w, &d) == RC_OK);
    CHECK(api.world(handle, RC_TICK, &w, &d) == RC_OK);
    CHECK(d.status == RC_ROUTES_UNAVAILABLE && d.command == RC_COMMAND_NONE);
    CHECK(api.preview(handle, &w, buffer, 4, &needed) == RC_OK); CHECK(needed == 1);
    w.routes_snapshot_id = w.snapshot_id;
    w.route_context_bytes = 0;
    CHECK(api.world(handle, RC_TICK, &w, &d) == RC_OK); CHECK(d.status == RC_ROUTES_UNAVAILABLE);
    w.route_context_bytes = 4;
    pass("stale or context-free native evidence blocks movement while preserving preview");

    auto bad = w; bad.provinces = nullptr;
    CHECK(api.world(handle, RC_ENABLE, &bad, &d) == RC_INVALID_ARGUMENT);
    bad = w; bad.edge_count = RC_MAX_EDGES + 1;
    CHECK(api.world(handle, RC_ENABLE, &bad, &d) == RC_INVALID_ARGUMENT);
    bad = w; bad.session_utf8 = "\xc0\x80"; bad.session_bytes = 2;
    CHECK(api.world(handle, RC_ENABLE, &bad, &d) == RC_INVALID_ARGUMENT);
    bad = w; bad.size--;
    CHECK(api.world(handle, RC_ENABLE, &bad, &d) == RC_ABI_MISMATCH);
    bad = w; bad.flags |= 0x100;
    CHECK(api.world(handle, RC_ENABLE, &bad, &d) == RC_INVALID_ARGUMENT);
    CHECK(api.preview(handle, &w, nullptr, 1, &needed) == RC_INVALID_ARGUMENT);
    CHECK(api.ack(handle, 0, RC_ACCEPTED) == RC_INVALID_ARGUMENT);
    CHECK(api.world(handle, RC_ENABLE, &w, &d) == RC_OK);
    provinces[1].id = 1;
    CHECK(api.world(handle, RC_TICK, &w, &d) == RC_INVALID_WORLD);
    CHECK(api.configuration(handle, &configuration) == RC_OK); CHECK(!configuration.enabled);
    provinces[1].id = 2;
    pass("bounded counts, nulls, UTF-8, struct size, flags, and duplicate world data validated");

    CHECK(api.destroy(handle) == RC_OK);
    CHECK(api.configuration(handle, &configuration) == RC_INVALID_HANDLE);
    CHECK(api.destroy(handle) == RC_INVALID_HANDLE);
    RcHandle next{}; CHECK(api.create(&create, &next) == RC_OK); CHECK(next != handle);
    CHECK(api.destroy(next) == RC_OK); CHECK(FreeLibrary(module));
    pass("destroyed handles cannot access or alias new controllers");
    std::cout << scenarios << " dynamic bridge scenarios passed\n";
}
