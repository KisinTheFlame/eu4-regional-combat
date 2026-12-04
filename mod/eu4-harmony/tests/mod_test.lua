-- The mod as the player drives it: the toggle, the settings window, the map
-- preview, the daily decision, a manual order, and the save.
local castile = require("helpers.castile")

local ARMY = 42

-- The mod opened on Castile, unpaused, in a session.
local function opened(language)
  local mod = open()
  mod:world(castile())
  mod:answer("time.get", { paused = false, speed = 2 })
  if language then mod:language(language) end
  mod:session(nil)
  mod:frame()
  return mod
end

test("the toggle turns a task on at the army's place, and the save keeps it", function()
  local mod = opened()
  assert(mod:element("toggle").visible == true)
  assert(mod:element("glow").visible == false)
  mod:button("toggle")
  assert(mod:element("glow").visible == true)
  local saved = mod:save()
  assert(#saved.armies == 1)
  local a = saved.armies[1]
  assert(a.army == ARMY and a.enabled == true and a.center == 1 and a.radius == 5)
end)

test("the settings window changes the task's radius at once", function()
  local mod = opened("simp_chinese")
  mod:button("toggle", { right = true })
  local w = mod:window("settings")
  assert(w.open == true and w.radius.text == "半径 5", w.radius.text)
  assert(#mod:save().armies == 0, "opened, nothing changed")
  mod:press("settings", "plus", { shift = true })
  assert(mod:window("settings").radius.text == "半径 10", mod:window("settings").radius.text)
  local a = mod:save().armies[1]
  assert(a.radius == 10 and a.enabled == false)
  mod:button("toggle", { right = true })
  assert(mod:window("settings").open == false, "a second right click closes it")
  mod:button("toggle", { right = true })
  mod:close("settings")
  assert(mod:window("settings").open == false)
  mod:button("toggle", { right = true })
  mod:press("settings", "minus", { ctrl = true })
  assert(mod:window("settings").minus.enabled == false)
  assert(mod:save().armies[1].radius == 0)
end)

test("a manual order turns the task off, and a new session restores the save's tasks", function()
  local mod = opened()
  mod:button("toggle")
  mod:army_ordered(ARMY)
  assert(mod:save().armies[1].enabled == false)
  -- Army 7 is not the player's any more: its task is not restored.
  mod:session({ armies = { { army = ARMY, enabled = true, center = 2, radius = 3 }, { army = 7, enabled = true, center = 2, radius = 3 } } })
  local saved = mod:save()
  assert(#saved.armies == 1 and saved.armies[1].enabled == true and saved.armies[1].center == 2 and saved.armies[1].radius == 3)
end)

test("the preview paints the range, the center in its own color", function()
  local mod = opened()
  mod:button("toggle", { right = true })
  mod:press("settings", "minus", { ctrl = true })
  mod:press("settings", "plus", { shift = true })
  mod:frame()
  local map = mod:map()
  local painted = {}
  for province in pairs(map) do painted[#painted + 1] = province end
  table.sort(painted)
  assert(table.concat(painted, ",") == "1,2,3,4", table.concat(painted, ","))
  assert(map[1].r == 255 and map[1].g == 200 and map[2].b == 255)
  mod:close("settings")
  mod:frame()
  assert(mod:map() == nil)
end)

test("a task attacks a visible enemy in range, once a day", function()
  local mod = open()
  local w = castile()
  w.armies[2] = { id = 900, owner = "GRA", province = 3, regiments = 5 }
  mod:world(w)
  mod:answer("time.get", { paused = false, speed = 2 })
  mod:session(nil)
  mod:frame()
  mod:button("toggle")
  mod:frame()
  local moves = mod:calls("army.move")
  assert(#moves == 1 and moves[1].army == ARMY and moves[1].province == 3, #moves)
  -- Decided today: no second order until the date changes.
  mod:frame()
  assert(#mod:calls("army.move") == 1)
  assert(#mod:errors() == 0, mod:errors()[1])
end)

test("a neighbor the army may not step to stays out of the range, and the task still decides", function()
  local mod = open()
  mod:world(castile())
  mod:answer("time.get", { paused = false, speed = 2 })
  -- No military access to Murcia, two steps out.
  mod:answer("army.can_step", function(request) return request.to ~= 3 end)
  mod:session(nil)
  mod:frame()
  mod:button("toggle")
  mod:frame()
  local log = table.concat(mod:log(), "\n")
  assert(#mod:errors() == 0, mod:errors()[1])
  assert(not log:find("refused", 1, true), log)
  assert(log:find("day %d+: waiting") or log:find("day %d+: returning"), log)
end)

test("the tooltip says how in all supported languages", function()
  for language, title in pairs({ simp_chinese = "§Y区域战斗§!\n", trad_chinese = "§Y區域戰鬥§!\n", english = "§YRegional Combat§!\n" }) do
    local mod = opened(language)
    local tooltip = mod:element("toggle").tooltip
    assert(tooltip:sub(1, #title) == title and tooltip:find("Shift", 1, true) and tooltip:find("Ctrl", 1, true), tooltip)
  end
end)

test("shrinking preview radius reuses the day's BFS tree without querying can_step again", function()
  local mod = opened()
  mod:button("toggle", { right = true })
  mod:frame()
  local after_open = #mod:calls("army.can_step")
  assert(after_open > 0, "initial preview queries steps")
  mod:press("settings", "minus")
  mod:frame()
  mod:press("settings", "minus")
  mod:frame()
  mod:press("settings", "minus")
  mod:frame()
  assert(#mod:calls("army.can_step") == after_open, "shrinking radius must not query can_step again")
  local map = mod:map()
  assert(map[1] and map[2] and map[3] and map[4] == nil, "shrunk preview stops at radius 2")
end)

test("non-strait destinations are checked at most once per day while straits are checked per edge", function()
  -- Diamond 1 -> {2, 3} -> 4 where 2 -> 4 is a blocked strait and 3 -> 4 is plain land.
  local mod = open()
  local w = castile()
  w.provinces = {
    { id = 1, name = "A", owner = "CAS", neighbors = { 2, 3 } },
    { id = 2, name = "B", owner = "CAS", neighbors = { 4 } },
    { id = 3, name = "C", owner = "CAS", neighbors = { 4 } },
    { id = 4, name = "D", owner = "CAS" },
  }
  mod:world(w)
  mod:answer("time.get", { paused = false, speed = 2 })
  mod:answer("province.neighbors", function(req)
    if req.province == 1 then return { { province = 2, strait = false }, { province = 3, strait = false } } end
    if req.province == 2 then return { { province = 1, strait = false }, { province = 4, strait = true } } end
    if req.province == 3 then return { { province = 1, strait = false }, { province = 4, strait = false } } end
    if req.province == 4 then return { { province = 2, strait = true }, { province = 3, strait = false } } end
    return {}
  end)
  mod:answer("army.can_step", function(req)
    -- Strait 2 -> 4 is blockaded, but land 3 -> 4 is open.
    return not (req.from == 2 and req.to == 4)
  end)
  mod:session(nil)
  mod:frame()
  mod:button("toggle", { right = true })
  mod:frame()
  local map = mod:map()
  assert(map[1] and map[2] and map[3] and map[4], "blocked strait must not mark province 4 unenterable over land")
  -- 1->2, 1->3, 2->4 (blocked strait), 3->4 (land): 4 calls total (no back-edges or duplicate checks).
  assert(#mod:calls("army.can_step") == 4, "expected 4 can_step calls, got " .. #mod:calls("army.can_step"))
end)

test("exiled and normal armies do not share the same access cache bucket", function()
  local mod = open()
  local w = castile()
  w.armies = {
    { id = 42, owner = "CAS", province = 1, regiments = 10 },
    { id = 43, owner = "CAS", province = 1, regiments = 10, blocked = { "exiled" } },
  }
  w.selected = 42
  mod:world(w)
  mod:answer("time.get", { paused = false, speed = 2 })
  mod:answer("army.can_step", function(req)
    if req.army == 42 and req.to == 3 then return false end
    return true
  end)
  mod:session(nil)
  mod:frame()
  mod:button("toggle", { right = true })
  mod:frame()
  assert(mod:map()[3] == nil, "normal army cannot enter province 3")
  -- Close settings, switch selection to the exiled army on the same day, then preview it.
  mod:close("settings")
  mod:frame()
  mod:answer("army.selected", 43)
  mod:frame()
  mod:button("toggle", { right = true })
  mod:frame()
  local map = mod:map()
  assert(map ~= nil and map[3] ~= nil and map[4] ~= nil, "exiled army must not inherit normal army's denied access")
end)

test("issuing a move scans the range only once in the synchronous frame", function()
  local mod = open()
  local w = castile()
  w.armies[2] = { id = 900, owner = "GRA", province = 3, regiments = 5 }
  mod:world(w)
  mod:answer("time.get", { paused = false, speed = 2 })
  mod:session(nil)
  mod:frame()
  mod:button("toggle")
  mod:frame()
  assert(#mod:calls("army.move") == 1)
  -- Four provinces in range: one pass of army.at instead of two.
  assert(#mod:calls("army.at") == 4, "expected 4 army.at calls, got " .. #mod:calls("army.at"))
end)

test("transient error mid-BFS does not corrupt range cache or lose subtrees", function()
  -- 1 -> {2, 3}, 2 -> 4 (enemy), 3 -> 5. Fail on 1 -> 3 once, then succeed.
  local mod = open()
  local w = castile()
  w.provinces = {
    { id = 1, name = "A", owner = "CAS", neighbors = { 2, 3 } },
    { id = 2, name = "B", owner = "CAS", neighbors = { 4 } },
    { id = 3, name = "C", owner = "CAS", neighbors = { 5 } },
    { id = 4, name = "D", owner = "CAS" },
    { id = 5, name = "E", owner = "CAS" },
  }
  w.armies[2] = { id = 900, owner = "GRA", province = 4, regiments = 5 }
  mod:world(w)
  mod:answer("time.get", { paused = false, speed = 2 })
  local failed_once = false
  mod:answer("army.can_step", function(req)
    if req.from == 1 and req.to == 3 and not failed_once then
      failed_once = true
      return nil, "not_ready", "temporary"
    end
    return true
  end)
  mod:session(nil)
  mod:frame()
  mod:button("toggle")
  -- First frame hits not_ready mid-frontier (after 1->2 succeeded); retry 30 frames later.
  for _ = 1, 31 do mod:frame() end
  local map = mod:map()
  assert(map and map[1] and map[2] and map[3] and map[4] and map[5], "all reachable provinces must survive retry")
  local moves = mod:calls("army.move")
  assert(#moves == 1 and moves[1].province == 4, "core.lua must still see subtree through province 2 to enemy at 4")
end)

test("incremental radius growth reuses earlier levels and handles radius zero", function()
  local mod = open()
  local w = castile()
  w.provinces = {
    { id = 1, name = "P1", owner = "CAS", neighbors = { 2 } },
    { id = 2, name = "P2", owner = "CAS", neighbors = { 3 } },
    { id = 3, name = "P3", owner = "CAS", neighbors = { 4 } },
    { id = 4, name = "P4", owner = "CAS", neighbors = { 5 } },
    { id = 5, name = "P5", owner = "CAS", neighbors = { 6 } },
    { id = 6, name = "P6", owner = "CAS" },
  }
  mod:world(w)
  mod:answer("time.get", { paused = false, speed = 2 })
  mod:session(nil)
  mod:frame()
  mod:button("toggle", { right = true })
  mod:press("settings", "minus", { ctrl = true }) -- radius 0
  mod:frame()
  assert(#mod:calls("army.can_step") == 0, "radius 0 queries no steps")
  assert(mod:map()[1] and mod:map()[2] == nil)

  mod:press("settings", "plus") -- radius 1: 1->2
  mod:frame()
  assert(#mod:calls("army.can_step") == 1)
  assert(mod:map()[2] and mod:map()[3] == nil)

  mod:press("settings", "plus") -- radius 2: 2->3
  mod:frame()
  assert(#mod:calls("army.can_step") == 2)
  assert(mod:map()[3] and mod:map()[4] == nil)

  mod:press("settings", "plus")
  mod:press("settings", "plus") -- radius 4: 3->4, 4->5
  mod:frame()
  assert(#mod:calls("army.can_step") == 4)
  assert(mod:map()[5] and mod:map()[6] == nil)

  mod:press("settings", "minus")
  mod:press("settings", "minus")
  mod:press("settings", "minus") -- radius 1: 0 new calls
  mod:frame()
  assert(#mod:calls("army.can_step") == 4)
  assert(mod:map()[2] and mod:map()[3] == nil)

  mod:press("settings", "plus")
  mod:press("settings", "plus")
  mod:press("settings", "plus")
  mod:press("settings", "plus") -- radius 5: only 5->6
  mod:frame()
  assert(#mod:calls("army.can_step") == 5, "expected 5 total can_step calls, got " .. #mod:calls("army.can_step"))
  assert(mod:map()[6] ~= nil)
end)

test("day rollover invalidates access and range caches", function()
  local mod = open()
  local w = castile()
  w.armies[2] = { id = 900, owner = "GRA", province = 3, regiments = 5 }
  mod:world(w)
  mod:answer("time.get", { paused = false, speed = 2 })
  local access = false
  mod:answer("army.can_step", function(req)
    if req.to == 3 then return access end
    return true
  end)
  mod:session(nil)
  mod:frame()
  mod:button("toggle")
  mod:frame()
  assert(mod:map()[3] == nil, "day 1: province 3 denied")
  assert(#mod:calls("army.move") == 0, "day 1: cannot attack enemy in denied province 3")

  -- Next day: access granted, cache must clear so daily decision attacks province 3.
  access = true
  mod:day("1444.11.12")
  mod:frame()
  local moves = mod:calls("army.move")
  assert(#moves == 1 and moves[1].province == 3, "day 2: refreshed range must reach newly accessible enemy at 3")
end)

test("army outside its fixed range still snapshots and returns to center", function()
  local mod = open()
  local w = castile()
  w.armies = { { id = 42, owner = "CAS", province = 4, regiments = 10 } }
  mod:world(w)
  mod:answer("time.get", { paused = false, speed = 2 })
  mod:session({ armies = { { army = 42, enabled = true, center = 1, radius = 1 } } })
  mod:frame()
  assert(#mod:errors() == 0, mod:errors()[1])
  local moves = mod:calls("army.move")
  assert(#moves == 1 and moves[1].province == 1, "army outside range should return to center 1")
end)

test("two non-exiled armies do not share access or range caches", function()
  local mod = open()
  local w = castile()
  w.armies = {
    { id = 42, owner = "CAS", province = 1, regiments = 10 },
    { id = 43, owner = "CAS", province = 1, regiments = 10 },
  }
  w.selected = 42
  mod:world(w)
  mod:answer("time.get", { paused = false, speed = 2 })
  -- Simulate army 43 having conquistador/condottieri access that army 42 lacks.
  mod:answer("army.can_step", function(req)
    if req.army == 42 and req.to == 3 then return false end
    return true
  end)
  mod:session(nil)
  mod:frame()
  mod:button("toggle", { right = true })
  mod:frame()
  assert(mod:map()[3] == nil, "army 42 cannot enter province 3")

  mod:close("settings")
  mod:frame()
  mod:answer("army.selected", 43)
  mod:frame()
  mod:button("toggle", { right = true })
  mod:frame()
  local map = mod:map()
  assert(map and map[3] ~= nil and map[4] ~= nil, "army 43 must not inherit army 42's denied access")
end)

test("denied non-strait destination is cached and short-circuits later land and strait checks", function()
  -- 1 -> {2, 3}; 2 -> 4 (land, denied); 3 -> 4 (strait, must short-circuit without calling can_step);
  -- 2 -> 5 (land, denied); 3 -> 5 (land, must hit enterable[5] == false cache).
  local mod = open()
  local w = castile()
  w.provinces = {
    { id = 1, name = "P1", owner = "CAS", neighbors = { 2, 3 } },
    { id = 2, name = "P2", owner = "CAS", neighbors = { 4, 5 } },
    { id = 3, name = "P3", owner = "CAS", neighbors = { 4, 5 } },
    { id = 4, name = "P4", owner = "CAS" },
    { id = 5, name = "P5", owner = "CAS" },
  }
  mod:world(w)
  mod:answer("time.get", { paused = false, speed = 2 })
  mod:answer("province.neighbors", function(req)
    if req.province == 1 then return { { province = 2, strait = false }, { province = 3, strait = false } } end
    if req.province == 2 then return { { province = 1, strait = false }, { province = 4, strait = false }, { province = 5, strait = false } } end
    if req.province == 3 then return { { province = 1, strait = false }, { province = 4, strait = true }, { province = 5, strait = false } } end
    return {}
  end)
  mod:answer("army.can_step", function(req)
    return req.to ~= 4 and req.to ~= 5
  end)
  mod:session(nil)
  mod:frame()
  mod:button("toggle", { right = true })
  mod:frame()
  local map = mod:map()
  assert(map[1] and map[2] and map[3] and map[4] == nil and map[5] == nil)
  -- Only 4 calls: 1->2, 1->3, 2->4, 2->5. Both 3->4 (strait) and 3->5 (land) short-circuit from enterable cache.
  assert(#mod:calls("army.can_step") == 4, "expected 4 can_step calls, got " .. #mod:calls("army.can_step"))
end)
