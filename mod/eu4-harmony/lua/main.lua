-- Regional automatic combat, as an Harmony mod.
--
-- The player turns a task on for an own land army with the toggle button;
-- the army's location becomes the fixed center of a range (default radius
-- 5 land steps). Each game day the decision core (core.lua) chooses: attack
-- a visible enemy in range, recover an own province under hostile
-- occupation, or return to the center. Right-click opens the settings
-- window, whose radius takes effect at once, with a map preview, and closes
-- it again. A manual order or a lost battle turns the task off.
--
-- Texts are in eu4-harmony/localisation/; Harmony shows them in the
-- player language.
local core = require("core")
local world = require("world")

local DEFAULT_RADIUS = 5
local MAX_RADIUS = core.MAX_RADIUS
-- A decision that could not be made is tried again this many frames later,
-- a preview that could not be painted this many.
local RETRY_FRAMES = 15
local PREVIEW_RETRY_FRAMES = 30
local RANGE_COLOR = { r = 20, g = 75, b = 255 }
local CENTER_COLOR = { r = 255, g = 200, b = 0 }

local tasks = {} -- by army id
local session = 0
local serial = 0
local cursor = nil -- the army that decided last
local selected = nil
local editing = nil -- the settings window's army and the center it previews: { army, center }
local painted = nil -- what the map shows: "army:center:radius", or nil
local preview_retry = nil -- the frame a deferred preview is tried again
local frame = 0

local function new_task(army, center, radius, enabled)
  return {
    army = army, enabled = enabled, center = center, radius = radius,
    stop = false, -- turned off while our own order still runs: stop it
    core = nil, decided = nil, retry_at = 0, current_target = nil, last_error = nil, status = nil,
  }
end

local function turn_off(task, reason)
  if task.enabled or task.stop then log("army " .. task.army .. " task off: " .. reason) end
  task.enabled, task.stop, task.core, task.current_target = false, false, nil, nil
end

-- The radius after a click on minus or plus: 1, 5 with Shift, 10 with Ctrl.
local function adjust_radius(radius, click, plus)
  local step = click.ctrl and 10 or click.shift and 5 or 1
  if plus then return math.min(radius + step, MAX_RADIUS) end
  return math.max(radius - step, 0)
end

local function session_id()
  return "regional-combat/" .. session
end

local function task_for(army, center)
  if not tasks[army] then tasks[army] = new_task(army, center, DEFAULT_RADIUS, false) end
  return tasks[army]
end

local function radius_of(army)
  local task = tasks[army]
  return task and task.radius or DEFAULT_RADIUS
end

local function must(value, err, what)
  if err then error((what and what .. ": " or "") .. err.code .. ": " .. err.message, 0) end
  return value
end

local function toggle(game, army)
  local a = game.army.get(army)
  if not a then return end
  local task = task_for(army, a.province)
  if task.enabled then
    -- Only an order this task gave is cancelled; the decision core stops it.
    task.stop = a.route_by == "this_mod"
    task.enabled, task.decided = false, nil
    log("army " .. army .. " task off (toggle)" .. (task.stop and ", stopping its order" or ""))
  else
    task.enabled, task.stop, task.center, task.core, task.decided, task.retry_at = true, false, a.province, nil, nil, 0
    log("army " .. army .. " task on: center " .. task.center .. " radius " .. task.radius)
  end
  if editing and editing.army == army then editing.center = task.center end
end

local function open_settings(game, army)
  local a = game.army.get(army)
  if not a then return end
  local task = tasks[army]
  editing = { army = army, center = task and task.enabled and task.center or a.province }
  game.window.open("settings")
end

local function close_settings(game)
  editing = nil
  game.window.close("settings")
end

-- A click on minus or plus, which the task takes at once.
local function change_radius(click, plus)
  local e = editing
  if not e then return end
  local task = task_for(e.army, e.center)
  local radius = adjust_radius(task.radius, click, plus)
  if radius == task.radius then return end
  task.radius, task.decided = radius, nil
  log("army " .. e.army .. " radius " .. radius)
end

-- Shows the controls that fit the selection.
local function paint_ui(game)
  local now = game.army.selected()
  if now ~= selected then
    selected = now
    if editing and editing.army ~= selected then close_settings(game) end
  end
  local task = selected and tasks[selected]
  game.ui.toggle.visible = selected ~= nil
  game.ui.glow.visible = task ~= nil and task.enabled
  if editing then
    local radius = radius_of(editing.army)
    local w = game.window.settings
    w.radius.text = { key = "RC_RADIUS", values = { RADIUS = radius } }
    w.minus.enabled = radius > 0
    w.plus.enabled = radius < MAX_RADIUS
  end
end

-- Keeps the map preview in line with the settings window or the selected
-- task.
local function preview(game)
  local wanted
  if editing then
    wanted = { army = editing.army, center = editing.center, radius = radius_of(editing.army) }
  elseif selected and tasks[selected] and tasks[selected].enabled then
    local t = tasks[selected]
    wanted = { army = t.army, center = t.center, radius = t.radius }
  end
  local key = wanted and (wanted.army .. ":" .. wanted.center .. ":" .. wanted.radius) or nil
  if key == painted and not preview_retry then return end
  if preview_retry and preview_retry > frame then return end
  local ok, why = pcall(function()
    if not wanted then
      if painted then must(game.map.release()) end
      return
    end
    local a = must(game.army.get(wanted.army))
    local s = must(game.session.get())
    local _, members = world.range(game, world.day(s.date), wanted.army, a.province, wanted.center, wanted.radius)
    local colors = {}
    for p in pairs(members) do colors[p] = p == wanted.center and CENTER_COLOR or RANGE_COLOR end
    must(game.map.paint(colors))
  end)
  if ok then
    painted, preview_retry = key, nil
  else
    log("preview deferred: " .. tostring(why))
    preview_retry = frame + PREVIEW_RETRY_FRAMES
  end
end

-- One decision of a task: the core ticked on a fresh snapshot, and its
-- command, if any, given once a second snapshot still justifies it.
local function run(game, task, day)
  if task.stop then
    local a = must(game.army.get(task.army))
    if #a.route == 0 then
      task.stop, task.core = false, nil
      return
    end
  end
  serial = serial + 1
  local before = world.snapshot(game, session_id(), serial, task, task.current_target)
  local w = before.value
  local configuration = { army = task.army, center = task.center, radius = task.radius, enabled = task.enabled or task.stop }
  if not task.core then
    local c = core.new(task.army)
    if not c:restore(configuration, w, true) then error("the decision core refused the task", 0) end
    task.core = c
  end
  local c = task.core
  local current = c:configuration()
  if task.enabled and (not current.enabled or current.center ~= task.center) then
    configuration.enabled = true
    c:restore(configuration, w, true)
  end
  if c:configuration().radius ~= task.radius then
    c:begin_settings(w)
    c:set_draft_radius(task.radius)
    c:apply_settings()
  end
  local decision = task.stop and c:disable(w) or c:tick(w)
  if decision.command.kind == "none" and task.stop then task.stop = false end
  task.decided = day
  if decision.status ~= task.status then
    task.status = decision.status
    log("army " .. task.army .. " day " .. day .. ": " .. decision.status)
  end
  local command = decision.command
  if command.kind == "none" then return end
  local accepted, why = pcall(function()
    serial = serial + 1
    local after = world.snapshot(game, session_id(), serial, task, command.destination)
    if command.kind == "move" and not world.target_valid(before, after, command.destination, task.center) then
      error("target moved, disappeared or left the range", 0)
    end
    -- A route this task did not give is never replaced or cancelled.
    local army = must(game.army.get(task.army))
    if #army.route > 0 and army.route_by ~= "this_mod" then error("the army follows a route this task did not give", 0) end
    if command.kind == "move" then
      must(game.army.move(task.army, command.destination))
    else
      must(game.army.stop(task.army))
    end
  end)
  c:command_result(command.sequence, accepted)
  if accepted then
    if command.kind == "move" then
      task.current_target = command.destination
    else
      task.stop, task.current_target = false, nil
    end
  end
  log("army " .. task.army .. " " .. command.kind .. (command.destination and (" to " .. command.destination) or "") .. ": " .. (accepted and "accepted" or tostring(why)))
end

-- One decision for one task that has not decided today, the next after the
-- last army that did.
local function step(game)
  local s = game.session.get()
  if not s then return end
  local time = game.time.get()
  if not time or time.paused then return end
  local day = world.day(s.date)
  local due = {}
  for army, t in pairs(tasks) do
    if (t.enabled or t.stop) and t.decided ~= day and t.retry_at <= frame then due[#due + 1] = army end
  end
  if #due == 0 then return end
  table.sort(due)
  local id = due[1]
  for _, army in ipairs(due) do
    if cursor and army > cursor then id = army; break end
  end
  cursor = id
  local task = tasks[id]
  local a = game.army.get(id)
  if not a or a.kind ~= "army" then
    log("army " .. id .. " is gone; task dropped")
    tasks[id] = nil
    return
  end
  local ok, why = pcall(run, game, task, day)
  if ok then
    task.last_error = nil
  else
    task.retry_at = frame + RETRY_FRAMES
    if task.last_error ~= why then
      log("army " .. id .. " deferred: " .. tostring(why))
      task.last_error = why
    end
  end
end

---@type eu4.Handlers
return {
  windows = {
    -- The selected army's radius, beside the army panel's buttons.
    settings = {
      size = { 330, 150 },
      title = { key = "RC_TITLE" },
      panel = false,
      moveable = false,
      anchor = "top_left",
      offset = { 602, 329 },
      items = {
        { type = "row", spacing = 27, items = {
          { type = "button", name = "minus", sprite = "GFX_arrow_left_big", size = { 24, 24 } },
          { type = "text", name = "radius", size = { 180, 24 }, align = "center" },
          { type = "button", name = "plus", sprite = "GFX_arrow_right_big", size = { 24, 24 } },
        }},
      },
    },
  },

  on_session = function(game, saved)
    tasks, editing, selected, painted, preview_retry, cursor = {}, nil, nil, nil, nil, nil
    world.reset()
    local s = game.session.get()
    session = s and s.number or 0
    game.ui.toggle.tooltip = { key = "RC_TOOLTIP" }
    local own = {}
    for _, a in ipairs(game.army.list() or {}) do
      if a.kind == "army" then own[a.id] = true end
    end
    for _, kept in ipairs(type(saved) == "table" and saved.armies or {}) do
      if math.type(kept.army) == "integer" and own[kept.army] and math.type(kept.center) == "integer" and math.type(kept.radius) == "integer" then
        tasks[kept.army] = new_task(kept.army, kept.center, math.max(0, math.min(kept.radius, MAX_RADIUS)), kept.enabled == true)
      end
    end
    local restored = 0
    for _ in pairs(tasks) do restored = restored + 1 end
    log("session " .. session .. ": restored " .. restored .. " task(s)")
  end,

  on_frame = function(game)
    frame = frame + 1
    paint_ui(game)
    preview(game)
    step(game)
  end,

  on_button = function(game, name, click)
    local army = selected
    if not army then return end
    if name == "toggle" and not click.right then
      toggle(game, army)
    elseif name == "toggle" and editing and editing.army == army then
      close_settings(game)
    elseif name == "toggle" then
      open_settings(game, army)
    elseif name == "settings.minus" or name == "settings.plus" then
      change_radius(click, name == "settings.plus")
    end
    paint_ui(game)
  end,

  on_window = function(game, name, open)
    if name == "settings" and not open then editing = nil end
  end,

  on_army_ordered = function(game, army)
    if tasks[army] then turn_off(tasks[army], "manual order") end
  end,

  on_army_defeated = function(game, army)
    if tasks[army] then turn_off(tasks[army], "lost a battle") end
  end,

  on_map_lost = function(game)
    painted = nil
  end,

  -- What the save keeps: each task's army, whether it is on, its center
  -- and radius; the shape the native extension wrote, so its saves load.
  save_data = function(game)
    local armies = {}
    for army, t in pairs(tasks) do
      armies[#armies + 1] = { army = army, enabled = t.enabled, center = t.center, radius = t.radius }
    end
    table.sort(armies, function(a, b) return a.army < b.army end)
    return { armies = armies }
  end,
}
