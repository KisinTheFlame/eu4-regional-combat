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

test("the tooltip says how in both languages", function()
  for language, title in pairs({ simp_chinese = "§Y区域战斗§!\n", english = "§YRegional Combat§!\n" }) do
    local mod = opened(language)
    local tooltip = mod:element("toggle").tooltip
    assert(tooltip:sub(1, #title) == title and tooltip:find("Shift", 1, true) and tooltip:find("Ctrl", 1, true), tooltip)
  end
end)
