-- The decision core: one controller per army, choosing each game day to
-- attack a visible enemy in range, recover an own province under hostile
-- occupation, or return to the fixed center. Pure Lua: it knows nothing of
-- the game, only the world snapshot it is given (world.lua builds it).
--
-- The range is geographic: the fewest land steps from the center over
-- range_edges (access rights and open straits, forts ignored). Movement
-- needs the game's own routes from the army's actual origin
-- (exact_routes); a target is ranked by the hop count of that route.
--
-- An army key is any value compared with == and <: the army's id in the
-- game. session_id changes on every campaign or load, even when the date
-- repeats. The adapter reports a manual order or a defeat before passing
-- later ticks, and acknowledges every command exactly once.
--
-- A world snapshot:
--   { session_id, complete, paused, day,
--     army = { key, province, destination, in_battle, retreating,
--              movement_locked, can_accept_orders },
--     provinces = { [id] = { id, owned_by_player, occupied_by_hostile } },
--     range_edges = { [id] = { neighbor, ... } },
--     enemies = { { key, province, visible, legally_attackable }, ... },
--     snapshot_id,
--     exact_routes = { snapshot_id, origins = { [origin] = { complete,
--                      path_context, steps = { [province] = hops } } } },
--     simulation_graph_allowed }  -- a test's fallback: the range is movement too
local M = {}

local MAX_RADIUS = 1000000

local function radius_valid(radius)
  return math.type(radius) == "integer" and radius >= 0 and radius <= MAX_RADIUS
end

-- Fewest steps from origin over range_edges, up to limit.
local function range_distances(world, origin, limit)
  local result = {}
  if not world.provinces[origin] then return result end
  limit = limit or math.huge
  result[origin] = 0
  local queue, first = { origin }, 1
  while queue[first] do
    local province = queue[first]
    first = first + 1
    local distance = result[province]
    if distance < limit then
      for _, adjacent in ipairs(world.range_edges[province] or {}) do
        if result[adjacent] == nil then
          result[adjacent] = distance + 1
          queue[#queue + 1] = adjacent
        end
      end
    end
  end
  return result
end

-- Hops of the game's routes from the army's origin; nil when unknown.
local function reachable_distances(world)
  local origin = world.army.province
  if world.exact_routes then
    if not world.snapshot_id or world.exact_routes.snapshot_id ~= world.snapshot_id then return nil end
    local found = world.exact_routes.origins[origin]
    if not found or not found.complete or not found.path_context or found.path_context == "" then return nil end
    return found.steps
  end
  if world.simulation_graph_allowed then return range_distances(world, origin) end
  return nil
end

local function orders_blocked(world)
  local a = world.army
  return a.can_accept_orders == false or a.in_battle or a.retreating or a.movement_locked
end

local function sorted_keys(t)
  local keys = {}
  for k in pairs(t) do keys[#keys + 1] = k end
  table.sort(keys)
  return keys
end

-- Whether rank a goes before rank b, compared element by element.
local function before(a, b)
  for i = 1, #a do
    if a[i] ~= b[i] then return a[i] < b[i] end
  end
  return false
end

local Controller = {}
Controller.__index = Controller

function M.new(army)
  local c = setmetatable({
    config = { army = army, center = 0, radius = 5, enabled = false },
    session = "",
    target = nil,
    last_day = nil,
    draft_radius = nil,
    draft_center = nil,
    draft_session = "",
    status = "disabled",
    dirty = false,
    owns_order = false,
    pending_stop = false,
    deferred_decision = false,
    next_sequence = 0,
    pending_command = nil,
    command_day = nil,
    rejected_day = nil,
    pending_status = "disabled",
  }, Controller)
  return c
end

function Controller:configuration()
  local c = self.config
  return { army = c.army, center = c.center, radius = c.radius, enabled = c.enabled }
end

function Controller:has_pending_command()
  return self.pending_command ~= nil
end

function Controller:valid(world)
  if not world.complete or not world.session_id or world.session_id == "" or self.config.army == nil
      or world.army.key ~= self.config.army or not world.provinces[world.army.province] then
    return false
  end
  if world.army.destination and not world.provinces[world.army.destination] then return false end
  for id, province in pairs(world.provinces) do
    if id == 0 or id ~= province.id then return false end
  end
  for from, neighbors in pairs(world.range_edges) do
    if not world.provinces[from] then return false end
    for _, to in ipairs(neighbors) do
      if not world.provinces[to] then return false end
    end
  end
  local seen = {}
  for _, enemy in ipairs(world.enemies) do
    if enemy.visible then -- Hidden positions are not used, even for validation.
      if enemy.key == nil or not world.provinces[enemy.province] or seen[enemy.key] then return false end
      seen[enemy.key] = true
    end
  end
  if world.exact_routes then
    for origin, routes in pairs(world.exact_routes.origins) do
      if not world.provinces[origin] then return false end
      if routes.complete and routes.steps[origin] ~= 0 then return false end
      for province, steps in pairs(routes.steps) do
        if not world.provinces[province] or steps < 0 or (province ~= origin and steps == 0) then return false end
      end
    end
  end
  return true
end

function Controller:clear()
  self.config.enabled = false
  self.target = nil
  self.last_day = nil
  self.dirty, self.owns_order, self.pending_stop, self.deferred_decision = false, false, false, false
  self.pending_command, self.command_day, self.rejected_day = nil, nil, nil
  self.status = "disabled"
end

function Controller:result(command)
  return { command = command or { kind = "none" }, status = self.status }
end

function Controller:issue(command, day)
  self.next_sequence = self.next_sequence + 1
  command.sequence = self.next_sequence
  self.pending_command = command
  self.command_day = day
  self.pending_status = self.status
  return self:result(command)
end

-- Accepted means the game took the order. Until then no other command comes;
-- a rejected one is retried no earlier than the next game day.
function Controller:command_result(sequence, accepted)
  local command = self.pending_command
  if not command or not sequence or sequence == 0 or command.sequence ~= sequence then return false end
  self.pending_command = nil
  if not accepted then
    self.rejected_day = self.command_day
    if command.kind == "stop" then self.pending_stop = true end
    self.status = "command_rejected"
    return true
  end
  self.rejected_day = nil
  if command.kind == "move" then
    self.owns_order = true
    if not self.config.enabled then self.pending_stop = true end
  elseif command.kind == "stop" then
    self.owns_order = false
    self.pending_stop = false
  end
  self.status = self.config.enabled and self.pending_status or "disabled"
  return true
end

function Controller:enable(world)
  self:clear()
  self:cancel_settings()
  if not self:valid(world) then self.status = "invalid_snapshot"; return false end
  self.session = world.session_id
  self.config.center = world.army.province
  self.config.enabled = true
  self.dirty = true
  self.status = "waiting"
  return true
end

-- The player turns it off: only this controller's own order is cancelled,
-- once orders may be given.
function Controller:disable(world)
  if not self:valid(world) then self:clear(); self.status = "invalid_snapshot"; return self:result() end
  if self.session ~= world.session_id then self:clear(); self.status = "session_changed"; return self:result() end
  self.config.enabled = false
  self.target = nil
  self.status = "disabled"
  if self.pending_command then self.status = "awaiting_command"; return self:result() end
  self.pending_stop = self.owns_order and world.army.destination ~= nil
  if not self.pending_stop or world.paused or orders_blocked(world) or self.rejected_day == world.day then return self:result() end
  return self:issue({ kind = "stop" }, world.day)
end

-- The player's own order stands: nothing is stopped.
function Controller:manual_command()
  self:clear()
end

function Controller:defeated()
  local notify = self.config.enabled
  self:clear()
  local decision = self:result()
  if notify then decision.notification = "disabled_after_defeat" end
  return decision
end

function Controller:split_off(army)
  return M.new(army)
end

-- This controller is the primary the player chose.
function Controller:merge_from(consumed)
  if consumed == self then return end
  consumed:manual_command()
  self.target = nil
  self.dirty = self.config.enabled
end

-- The caller verifies the save is the one the configuration came with.
-- Targets are never restored.
function Controller:restore(saved, world, verified)
  self:clear()
  self:cancel_settings()
  if not verified or saved.army ~= self.config.army or not radius_valid(saved.radius) or not self:valid(world)
      or (saved.enabled and not world.provinces[saved.center]) then
    return false
  end
  self.config = { army = saved.army, center = saved.center, radius = saved.radius, enabled = saved.enabled }
  self.session = world.session_id
  self.dirty = self.config.enabled
  self.status = self.config.enabled and "waiting" or "disabled"
  return true
end

function Controller:begin_settings(world)
  if not self:valid(world) or (self.config.enabled and world.session_id ~= self.session) then return false end
  self.draft_radius = self.config.radius
  self.draft_center = self.config.enabled and self.config.center or world.army.province
  self.draft_session = world.session_id
  return true
end

function Controller:set_draft_radius(radius)
  if not self.draft_radius or not radius_valid(radius) then return false end
  self.draft_radius = radius
  return true
end

function Controller:preview(world)
  if not self:valid(world) or (self.config.enabled and world.session_id ~= self.session)
      or (self.draft_radius and self.draft_session ~= world.session_id) then
    return {}
  end
  if not self.config.enabled and not self.draft_radius then return {} end
  return self:preview_from(world, self.draft_center or self.config.center, self.draft_radius or self.config.radius)
end

-- The provinces within radius steps of center, sorted; the army and the
-- controller are left as they are.
function Controller:preview_from(world, center, radius)
  if not self:valid(world) or not radius_valid(radius) or not world.provinces[center] then return {} end
  return sorted_keys(range_distances(world, center, radius))
end

function Controller:apply_settings()
  if not self.draft_radius then return false end
  self.config.radius = self.draft_radius
  self.dirty = true
  self:cancel_settings()
  return true
end

function Controller:cancel_settings()
  self.draft_radius, self.draft_center, self.draft_session = nil, nil, ""
end

-- At most one ordinary decision per game day; paused ticks give no order.
function Controller:tick(world)
  if not self:valid(world) then self:clear(); self.status = "invalid_snapshot"; return self:result() end
  if (self.session ~= "" and world.session_id ~= self.session) or (self.last_day and world.day < self.last_day) then
    self:clear(); self.status = "session_changed"; return self:result()
  end
  if self.pending_command then self.status = "awaiting_command"; return self:result() end
  if self.rejected_day == world.day then self.status = "command_rejected"; return self:result() end
  if self.pending_stop and not world.paused and not orders_blocked(world) then
    if world.army.destination then return self:issue({ kind = "stop" }, world.day) end
    self.pending_stop, self.owns_order = false, false
  end
  if not self.config.enabled then
    self.status = "disabled"
    return self:result()
  end
  if not world.provinces[self.config.center] then
    self:clear(); self.status = "invalid_snapshot"; return self:result()
  end
  if world.paused then
    local decision = self:result()
    decision.status = "paused"
    return decision
  end
  if self.last_day and world.day == self.last_day and not self.dirty and not self.deferred_decision then
    return self:result()
  end
  if orders_blocked(world) then
    self.status = "orders_blocked"
    self.deferred_decision = true
    return self:result()
  end
  self.last_day = world.day
  self.dirty, self.deferred_decision = false, false
  local range = range_distances(world, self.config.center, self.config.radius)
  local reachable = reachable_distances(world)
  if not reachable then
    self.status = "routes_unavailable"
    self.dirty = true -- A fresh route query may come the same day.
    return self:result()
  end
  local function allowed(province)
    return range[province] ~= nil and reachable[province] ~= nil
  end

  -- Valid work goes on, even when a new enemy shows up during a recovery.
  local keep = false
  local target = self.target
  if target and target.kind == "enemy" then
    for _, enemy in ipairs(world.enemies) do
      if target.enemy == enemy.key and enemy.visible and enemy.legally_attackable and allowed(enemy.province) then
        target.province = enemy.province
        keep = true
        break
      end
    end
  elseif target and target.kind == "recovery" then
    local found = world.provinces[target.province]
    keep = found ~= nil and found.owned_by_player and found.occupied_by_hostile and allowed(target.province)
  end
  if not keep then
    self.target = nil
    local best
    for _, enemy in ipairs(world.enemies) do
      if enemy.visible and enemy.legally_attackable and allowed(enemy.province) then
        local rank = { reachable[enemy.province], enemy.province, enemy.key }
        if not best or before(rank, best) then
          best = rank
          self.target = { kind = "enemy", province = enemy.province, enemy = enemy.key }
        end
      end
    end
    if not self.target then
      local nearest
      for _, id in ipairs(sorted_keys(world.provinces)) do
        local province = world.provinces[id]
        if province.owned_by_player and province.occupied_by_hostile and allowed(id) then
          local rank = { reachable[id], id }
          if not nearest or before(rank, nearest) then
            nearest = rank
            self.target = { kind = "recovery", province = id }
          end
        end
      end
    end
    if not self.target and reachable[self.config.center] ~= nil then
      self.target = { kind = "return", province = self.config.center }
    end
  end

  target = self.target
  if not target then self.status = "cannot_return"
  elseif target.kind == "enemy" then self.status = "attacking"
  elseif target.kind == "recovery" then self.status = "recovering"
  else self.status = world.army.province == self.config.center and "waiting" or "returning" end

  if target and target.province ~= world.army.province then
    if world.army.destination == target.province then return self:result() end
    return self:issue({ kind = "move", destination = target.province }, world.day)
  end
  if self.owns_order and world.army.destination ~= nil then
    self.pending_stop = true
    return self:issue({ kind = "stop" }, world.day)
  end
  self.owns_order = false
  return self:result()
end

M.MAX_RADIUS = MAX_RADIUS
M.range_distances = range_distances
return M
