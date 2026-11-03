-- The decision core's behavior, scenario by scenario, as the C++ core's
-- tests had it. The core is tested on its own: require("core") loads
-- eu4-harmony/lua/core.lua.
local core = require("core")

-- Eight provinces in a row, all the player's; the army in the first.
local function world()
  local w = {
    complete = true, simulation_graph_allowed = true, session_id = "campaign-1/load-1", day = 100,
    army = { key = "10/2", province = 1, can_accept_orders = true },
    provinces = {}, range_edges = {}, enemies = {},
  }
  for i = 1, 8 do
    w.provinces[i] = { id = i, owned_by_player = true, occupied_by_hostile = false }
    local edges = {}
    if i > 1 then edges[#edges + 1] = i - 1 end
    if i < 8 then edges[#edges + 1] = i + 1 end
    w.range_edges[i] = edges
  end
  return w
end

local function copy(t)
  if type(t) ~= "table" then return t end
  local c = {}
  for k, v in pairs(t) do c[k] = copy(v) end
  return c
end

local function enemy(id, province)
  return { key = id .. "/1", province = province, visible = true, legally_attackable = true }
end

-- A tick whose command the game accepts.
local function step(c, w)
  local d = c:tick(w)
  if d.command.kind ~= "none" then assert(c:command_result(d.command.sequence, true)) end
  return d
end

local function radius(c, w, value)
  assert(c:begin_settings(w))
  assert(c:set_draft_radius(value))
  assert(c:apply_settings())
end

local function move(d, destination)
  assert(d.command.kind == "move", "a move, not " .. d.command.kind)
  assert(d.command.destination == destination, "to " .. destination .. ", not " .. tostring(d.command.destination))
end

local function none(d) return d.command.kind == "none" end

local function same(list, expected)
  if #list ~= #expected then return false end
  for i = 1, #list do
    if list[i] ~= expected[i] then return false end
  end
  return true
end

local function configuration_equal(a, b)
  return a.army == b.army and a.center == b.center and a.radius == b.radius and a.enabled == b.enabled
end

test("BFS radius and fixed origin", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); radius(c, w, 2)
  assert(same(c:preview(w), { 1, 2, 3 }))
  w.army.province = 3
  assert(same(c:preview(w), { 1, 2, 3 }))
end)

test("dynamic access and strait changes", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); radius(c, w, 3)
  w.range_edges[2] = { 1 }
  assert(same(c:preview(w), { 1, 2 }))
  table.insert(w.range_edges[2], 3)
  assert(same(c:preview(w), { 1, 2, 3, 4 }))
end)

test("enemy takes precedence over nearer lost province without strength gate", function()
  local w = world(); w.provinces[2].occupied_by_hostile = true
  w.enemies = { enemy(20, 5) }; local c = core.new(w.army.key); assert(c:enable(w))
  move(step(c, w), 5); assert(c.target.kind == "enemy")
end)

test("nearest enemy can be on foreign land", function()
  local w = world(); w.enemies = { enemy(20, 5), enemy(21, 3) }
  w.provinces[3].owned_by_player = false
  local c = core.new(w.army.key); assert(c:enable(w)); move(step(c, w), 3)
end)

test("only player-owned lost provinces recovered", function()
  local w = world(); w.provinces[2] = { id = 2, owned_by_player = false, occupied_by_hostile = true }
  w.provinces[4].occupied_by_hostile = true
  local c = core.new(w.army.key); assert(c:enable(w)); move(step(c, w), 4)
end)

test("invisible and non-attackable enemies excluded", function()
  local w = world(); w.enemies = { enemy(20, 3), enemy(21, 2), enemy(22, 4) }
  w.enemies[1].visible = false; w.enemies[2].legally_attackable = false
  local c = core.new(w.army.key); assert(c:enable(w)); move(step(c, w), 4)
end)

test("valid enemy task not preempted by nearer enemy", function()
  local w = world(); w.enemies = { enemy(20, 5) }
  local c = core.new(w.army.key); assert(c:enable(w)); move(step(c, w), 5)
  w.army.destination = 5; table.insert(w.enemies, enemy(21, 2)); w.day = w.day + 1
  assert(none(step(c, w))); assert(c.target.enemy == "20/1")
end)

test("valid recovery not interrupted and completed recovery retargets", function()
  local w = world(); w.provinces[4].occupied_by_hostile = true
  local c = core.new(w.army.key); assert(c:enable(w)); move(step(c, w), 4)
  w.army.destination = 4; table.insert(w.enemies, enemy(21, 2)); w.day = w.day + 1
  assert(none(step(c, w))); assert(c.target.kind == "recovery")
  w.provinces[4].occupied_by_hostile = false; w.day = w.day + 1
  move(step(c, w), 2)
end)

test("moving enemy identity retained while destination updates", function()
  local w = world(); w.enemies = { enemy(20, 3) }
  local c = core.new(w.army.key); assert(c:enable(w)); move(step(c, w), 3)
  w.army.destination = 3; w.enemies[1].province = 4; w.day = w.day + 1
  move(step(c, w), 4); assert(c.target.enemy == "20/1")
end)

test("lost visibility abandons enemy rather than last-known pursuit", function()
  local w = world(); w.enemies = { enemy(20, 3) }
  local c = core.new(w.army.key); assert(c:enable(w)); move(step(c, w), 3)
  w.army.province = 2; w.army.destination = 3; w.enemies[1].visible = false; w.day = w.day + 1
  move(step(c, w), 1); assert(c.target.kind == "return")
end)

test("enemy moving outside fixed range cancels its order", function()
  local w = world(); w.enemies = { enemy(20, 3) }
  local c = core.new(w.army.key); assert(c:enable(w)); radius(c, w, 2); move(step(c, w), 3)
  w.army.destination = 3; w.enemies[1].province = 4; w.day = w.day + 1
  assert(step(c, w).command.kind == "stop")
end)

test("return immediately yields to new enemy on next daily check", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w))
  w.army.province = 4; move(step(c, w), 1); w.army.destination = 1
  table.insert(w.enemies, enemy(20, 5)); w.day = w.day + 1; move(step(c, w), 5)
end)

test("return also yields to new recovery target", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w))
  w.army.province = 4; move(step(c, w), 1); w.army.destination = 1
  w.provinces[3].occupied_by_hostile = true; w.day = w.day + 1; move(step(c, w), 3)
end)

test("blocked return waits but does not prevent reachable work", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w))
  w.army.province = 4; w.range_edges[4] = { 5 }; w.range_edges[5] = {}
  local d = step(c, w); assert(d.status == "cannot_return"); assert(d.notification == nil)
  table.insert(w.enemies, enemy(20, 5)); w.day = w.day + 1; move(step(c, w), 5)
end)

test("blocked return retries after access restored", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w))
  w.army.province = 4; w.range_edges[4] = {}
  assert(step(c, w).status == "cannot_return")
  w.range_edges[4] = { 3, 5 }; w.day = w.day + 1; move(step(c, w), 1)
end)

test("route may leave range while target remains inside", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); radius(c, w, 1)
  w.range_edges = { [1] = { 2, 3 }, [2] = { 4 }, [4] = { 3 }, [3] = { 1 } }
  w.army.province = 2; w.enemies = { enemy(20, 3) }
  assert(same(c:preview(w), { 1, 2, 3 })); move(step(c, w), 3)
end)

test("manual takeover disables without cancelling player order", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); w.enemies = { enemy(20, 4) }
  move(step(c, w), 4); w.army.destination = 7; c:manual_command()
  assert(none(step(c, w))); assert(not c:configuration().enabled)
end)

test("defeat disables and notifies exactly once", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w))
  assert(c:defeated().notification == "disabled_after_defeat")
  assert(c:defeated().notification == nil)
  w.day = w.day + 1; assert(step(c, w).status == "disabled")
end)

test("split preserves original and merge preserves primary configuration", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); radius(c, w, 2)
  local split = c:split_off("11/1"); assert(c:configuration().enabled); assert(not split:configuration().enabled)
  local secondary = core.new("12/1"); local second_world = copy(w); second_world.army.key = "12/1"
  assert(secondary:enable(second_world)); local saved = c:configuration()
  c:merge_from(secondary); assert(configuration_equal(c:configuration(), saved)); assert(not secondary:configuration().enabled)
end)

test("disabled merge primary does not inherit enabled secondary", function()
  local w = world(); local primary = core.new(w.army.key); local secondary = core.new("12/1")
  local sw = copy(w); sw.army.key = "12/1"; assert(secondary:enable(sw))
  primary:merge_from(secondary); assert(not primary:configuration().enabled)
end)

test("paused draft preview only changes live radius upon apply", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w))
  w.paused = true; assert(c:begin_settings(w)); assert(c:set_draft_radius(1))
  assert(same(c:preview(w), { 1, 2 })); assert(c:configuration().radius == 5)
  assert(none(step(c, w))); assert(c:apply_settings())
  assert(c:configuration().radius == 1); assert(c:configuration().center == 1)
end)

test("applied range cancellation deferred until movement unlocks", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); w.enemies = { enemy(20, 4) }
  move(step(c, w), 4); w.army.destination = 4; w.army.movement_locked = true
  radius(c, w, 1); assert(step(c, w).status == "orders_blocked")
  assert(none(step(c, w)))
  w.army.movement_locked = false; assert(step(c, w).command.kind == "stop")
end)

test("battle retreat and order permission gate commands", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); w.enemies = { enemy(20, 3) }
  w.army.in_battle = true; assert(none(step(c, w)))
  w.army.in_battle = false; w.army.retreating = true; assert(none(step(c, w)))
  w.army.retreating = false; w.army.can_accept_orders = false; assert(none(step(c, w)))
  w.army.can_accept_orders = true; move(step(c, w), 3)
end)

test("ordinary target selection runs once per game day", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); assert(step(c, w).status == "waiting")
  w.enemies = { enemy(20, 3) }; assert(none(step(c, w)))
  w.day = w.day + 1; move(step(c, w), 3); assert(none(step(c, w)))
end)

test("pause does not leave stale paused status after unpause", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); assert(step(c, w).status == "waiting")
  w.paused = true; assert(step(c, w).status == "paused")
  w.paused = false; assert(step(c, w).status == "waiting")
end)

test("verified save restores configuration and freshly selects target", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); radius(c, w, 2)
  local saved = c:configuration(); local restored = core.new(w.army.key)
  assert(not restored:restore(saved, w, false)); assert(not restored:configuration().enabled)
  assert(restored:restore(saved, w, true)); assert(configuration_equal(restored:configuration(), saved))
  assert(restored.target == nil); w.enemies = { enemy(20, 3) }; move(step(restored, w), 3)
end)

test("new load identity and incomplete snapshot both fail closed", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w))
  w.session_id = "campaign-1/load-2"
  assert(step(c, w).status == "session_changed"); assert(not c:configuration().enabled)
  assert(c:enable(w)); w.complete = false
  assert(step(c, w).status == "invalid_snapshot"); assert(not c:configuration().enabled)
end)

test("backward game date and reused army identity fail closed", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); step(c, w); w.day = w.day - 1
  assert(step(c, w).status == "session_changed"); assert(not c:configuration().enabled)
  assert(c:enable(w)); w.army.key = "10/3"
  assert(step(c, w).status == "invalid_snapshot")
end)

test("toggle cancellation deferred safely and emitted only once", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w)); w.enemies = { enemy(20, 3) }
  move(step(c, w), 3); w.army.destination = 3; w.army.movement_locked = true
  assert(none(c:disable(w))); assert(not c:configuration().enabled)
  w.army.movement_locked = false; assert(step(c, w).command.kind == "stop")
  assert(none(step(c, w)))
end)

test("radius boundaries and cancelled draft", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w))
  assert(c:begin_settings(w)); assert(not c:set_draft_radius(-1)); assert(not c:set_draft_radius(1000001))
  assert(c:set_draft_radius(0)); c:cancel_settings(); assert(c:configuration().radius == 5)
  radius(c, w, 0); assert(same(c:preview(w), { 1 }))
end)

test("corrupt persisted configuration and dangling graph edge rejected", function()
  local w = world(); local c = core.new(w.army.key); assert(c:enable(w))
  local saved = c:configuration(); saved.center = 0; assert(not c:restore(saved, w, true))
  saved.center = 1; saved.radius = 1000001; assert(not c:restore(saved, w, true))
  table.insert(w.range_edges[1], 999); assert(not c:enable(w))
end)

test("independent armies may select same target", function()
  local w = world(); local a = core.new(w.army.key); local b = core.new("11/1")
  local wb = copy(w); wb.army.key = "11/1"; w.enemies = { enemy(20, 3) }; wb.enemies = { enemy(20, 3) }
  assert(a:enable(w)); assert(b:enable(wb)); move(step(a, w), 3); move(step(b, wb), 3)
end)

test("rejected move never acquires ownership of existing player order", function()
  local w = world(); w.army.destination = 7; w.enemies = { enemy(20, 3) }
  local c = core.new(w.army.key); assert(c:enable(w))
  local command = c:tick(w); move(command, 3)
  assert(command.command.sequence ~= 0); assert(c:tick(w).status == "awaiting_command")
  assert(c:command_result(command.command.sequence, false))
  assert(none(c:disable(w)))
  assert(none(c:tick(w)))
end)

test("rejected move retries on next game day with fresh command identity", function()
  local w = world(); w.enemies = { enemy(20, 3) }; local c = core.new(w.army.key); assert(c:enable(w))
  local command = c:tick(w)
  assert(c:command_result(command.command.sequence, false))
  assert(c:tick(w).status == "command_rejected")
  assert(none(c:tick(w)))
  w.day = w.day + 1; local retry = c:tick(w); move(retry, 3)
  assert(retry.command.sequence > command.command.sequence)
  assert(c:command_result(retry.command.sequence, true))
end)

test("rejected stop is retained and retried until acknowledged", function()
  local w = world(); w.enemies = { enemy(20, 3) }; local c = core.new(w.army.key); assert(c:enable(w))
  move(step(c, w), 3); w.army.destination = 3
  local stop = c:disable(w); assert(stop.command.kind == "stop")
  assert(c:command_result(stop.command.sequence, false))
  assert(none(c:tick(w)))
  w.day = w.day + 1; local retry = c:tick(w); assert(retry.command.kind == "stop")
  assert(retry.command.sequence > stop.command.sequence)
  assert(c:command_result(retry.command.sequence, true))
  w.army.destination = nil; assert(none(c:tick(w)))
end)

test("stale and repeated command acknowledgements cannot alter newer task", function()
  local w = world(); w.enemies = { enemy(20, 3) }; local c = core.new(w.army.key); assert(c:enable(w))
  local old = c:tick(w); c:manual_command(); assert(c:enable(w))
  local current = c:tick(w)
  assert(current.command.sequence > old.command.sequence)
  assert(not c:command_result(old.command.sequence, true))
  assert(c:has_pending_command())
  assert(c:command_result(current.command.sequence, true))
  assert(not c:command_result(current.command.sequence, false))
end)

test("toggle off during pending move cancels it only after acceptance", function()
  local w = world(); w.enemies = { enemy(20, 3) }; local c = core.new(w.army.key); assert(c:enable(w))
  local command = c:tick(w); assert(c:disable(w).status == "awaiting_command")
  assert(not c:configuration().enabled)
  assert(c:command_result(command.command.sequence, true))
  w.army.destination = 3
  local stop = c:tick(w); assert(stop.command.kind == "stop")
  assert(c:command_result(stop.command.sequence, true))
end)

test("production previews geographic range but cannot move without native route evidence", function()
  local w = world(); w.simulation_graph_allowed = false; w.enemies = { enemy(20, 3) }
  local c = core.new(w.army.key); assert(c:enable(w))
  assert(c:tick(w).status == "routes_unavailable")
  assert(same(c:preview(w), { 1, 2, 3, 4, 5, 6 }))
  assert(none(c:tick(w)))
end)

test("current-origin native route hops rank targets without requiring any center query", function()
  local w = world(); w.snapshot_id = 7; w.simulation_graph_allowed = false
  w.exact_routes = { snapshot_id = 7, origins = { [2] = { complete = true, path_context = "actual-return-province-context", steps = { [2] = 0, [1] = 1, [3] = 5, [4] = 2 } } } }
  local c = core.new(w.army.key); assert(c:enable(w)); radius(c, w, 3)
  w.army.province = 2; w.enemies = { enemy(20, 3), enemy(21, 4) }
  move(step(c, w), 4)
  assert(same(c:preview(w), { 1, 2, 3, 4 }))
end)

test("fort-blocked enemy remains in geographical preview but reachable recovery is selected", function()
  local w = world(); w.snapshot_id = 9; w.simulation_graph_allowed = false
  w.enemies = { enemy(20, 3) }
  w.exact_routes = { snapshot_id = 9, origins = { [1] = { complete = true, path_context = "fort-context", steps = { [1] = 0, [2] = 1 } } } }
  local c = core.new(w.army.key); assert(c:enable(w)); radius(c, w, 2)
  assert(none(c:tick(w)))
  assert(c.target.kind == "return")
  assert(same(c:preview(w), { 1, 2, 3 }))
  w.provinces[2].occupied_by_hostile = true; w.day = w.day + 1
  move(step(c, w), 2); assert(c.target.kind == "recovery")
end)

test("stale incomplete and context-free exact routes stay unavailable until verified", function()
  local w = world(); w.snapshot_id = 10; w.enemies = { enemy(20, 3) }
  w.exact_routes = { snapshot_id = 9, origins = { [1] = { complete = true, path_context = "old-context", steps = { [1] = 0, [3] = 2 } } } }
  local c = core.new(w.army.key); assert(c:enable(w)); assert(c:tick(w).status == "routes_unavailable")
  w.exact_routes.snapshot_id = 10; w.exact_routes.origins[1].complete = false
  assert(c:tick(w).status == "routes_unavailable")
  w.exact_routes.origins[1].complete = true; w.exact_routes.origins[1].path_context = ""
  assert(c:tick(w).status == "routes_unavailable")
  w.exact_routes.origins[1].path_context = "verified-context"; move(step(c, w), 3)
end)

test("paused draft and applied previews do not require current-army native routes", function()
  local w = world(); w.simulation_graph_allowed = false; w.paused = true
  local c = core.new(w.army.key); assert(c:enable(w)); assert(c:begin_settings(w))
  assert(c:set_draft_radius(2))
  assert(same(c:preview(w), { 1, 2, 3 }))
  assert(c:configuration().radius == 5); assert(c:tick(w).status == "paused")
  assert(c:apply_settings()); w.paused = false
  assert(c:tick(w).status == "routes_unavailable")
  assert(same(c:preview(w), { 1, 2, 3 }))
end)

test("geographic radius ignores native detour length and excludes out-of-range short routes", function()
  local w = world(); w.simulation_graph_allowed = false; w.snapshot_id = 11
  w.enemies = { enemy(20, 3), enemy(21, 4) }
  w.exact_routes = { snapshot_id = 11, origins = { [1] = { complete = true, path_context = "detour-context", steps = { [1] = 0, [3] = 7, [4] = 1 } } } }
  local c = core.new(w.army.key); assert(c:enable(w)); radius(c, w, 2)
  move(step(c, w), 3)
  assert(same(c:preview(w), { 1, 2, 3 }))
end)
