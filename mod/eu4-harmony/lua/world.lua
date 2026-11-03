-- Builds the decision core's world snapshot from EU4 Harmony capabilities:
-- the geographic range under the army's access rights, own provinces under
-- hostile occupation, visible attackable enemies, and the game's own routes.
-- What the game will not answer yet (not_ready) is an error: the caller
-- tries again a little later.
local M = {}

-- Neighbors never change in a session; the province list and the range
-- edges are kept for one game day.
local neighbors_of, provinces_of_day, day_of_provinces, edges_cache = {}, nil, nil, {}

-- A new session: what was kept belongs to the old one.
function M.reset()
  neighbors_of, provinces_of_day, day_of_provinces, edges_cache = {}, nil, nil, {}
end

-- A date as a day number that grows with it (the game has no leap years).
local MONTH = { 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334 }
function M.day(date)
  return date.year * 365 + MONTH[date.month] + date.day
end

local function must(value, err, what)
  if err then error(what .. ": " .. err.code .. ": " .. err.message, 0) end
  return value
end

local function neighbors(game, id)
  local list = neighbors_of[id]
  if not list then
    list = must(game.province.neighbors(id))
    neighbors_of[id] = list
  end
  return list
end

-- Every province by number, kept for the day.
function M.provinces(game, day)
  if day_of_provinces ~= day then
    local byid = {}
    for _, p in ipairs(must(game.province.list())) do byid[p.id] = p end
    provinces_of_day, day_of_provinces, edges_cache = byid, day, {}
  end
  return provinces_of_day
end

local function passable(provinces, id)
  local p = provinces[id]
  return p ~= nil and p.kind == "land"
end

-- Provinces within radius steps of center over edges.
function M.members(center, radius, edges)
  local seen, queue, first = { [center] = 0 }, { center }, 1
  while queue[first] do
    local node = queue[first]
    first = first + 1
    if seen[node] < radius then
      for _, next in ipairs(edges[node] or {}) do
        if seen[next] == nil then
          seen[next] = seen[node] + 1
          queue[#queue + 1] = next
        end
      end
    end
  end
  return seen
end

-- The range around center the army may cross by land, forts ignored: the
-- steps it may take among provinces within radius (and from where it
-- stands), and the members. Kept for the day per army, center and radius.
function M.range(game, provinces, army, origin, center, radius)
  if not passable(provinces, center) or not passable(provinces, origin) then
    error("center or army location is not passable land", 0)
  end
  local key = army .. ":" .. origin .. ":" .. center .. ":" .. radius
  local kept = edges_cache[key]
  if kept then return kept.edges, kept.members end
  local relevant = M.members(center, radius, setmetatable({}, {
    __index = function(_, id)
      local list = {}
      for _, n in ipairs(neighbors(game, id)) do list[#list + 1] = n.province end
      return list
    end,
  }))
  relevant[origin] = relevant[origin] or 0
  local edges = {}
  for id in pairs(relevant) do
    local list = {}
    for _, n in ipairs(neighbors(game, id)) do
      if relevant[n.province] and must(game.army.can_step(army, id, n.province)) then
        list[#list + 1] = n.province
      end
    end
    edges[id] = list
  end
  local members = M.members(center, radius, edges)
  edges_cache[key] = { edges = edges, members = members }
  return edges, members
end

local function blocked_by(army, what)
  for _, b in ipairs(army.blocked) do
    if b == what then return true end
  end
  return false
end

-- Everything the decision core needs for one task, or an error saying why
-- it cannot decide now.
function M.snapshot(game, session_id, snapshot_id, task, current_target)
  local session = must(game.session.get())
  if must(game.time.get()).paused then error("paused", 0) end
  local me = must(game.army.get(task.army))
  if #me.blocked > 0 then error("the army cannot take orders now: " .. table.concat(me.blocked, ", "), 0) end
  local day = M.day(session.date)
  local provinces = M.provinces(game, day)
  local edges, members = M.range(game, provinces, task.army, me.province, task.center, task.radius)
  local player = session.player
  local occupied, enemies = {}, {}
  for id in pairs(members) do
    local p = provinces[id]
    if p.owner == player and p.controller and p.controller ~= player and must(game.country.hostile(p.controller, player)) then
      occupied[id] = true
    end
    if p.visible then
      for _, other in ipairs(must(game.army.at(id))) do
        if other.id ~= task.army and other.regiments > 0 and not blocked_by(other, "retreating") and not blocked_by(other, "exiled")
            and must(game.army.can_attack(task.army, other.id)) then
          enemies[#enemies + 1] = { key = other.id, province = id, visible = true, legally_attackable = true }
        end
      end
    end
  end
  local goals = { [task.center] = true, [me.province] = true }
  for _, e in ipairs(enemies) do goals[e.province] = true end
  for id in pairs(occupied) do goals[id] = true end
  if current_target then goals[current_target] = true end
  local steps = { [me.province] = 0 }
  for goal in pairs(goals) do
    local route, err = game.army.route_to(task.army, goal)
    if err and err.code == "not_ready" then error("route to " .. goal .. ": " .. err.message, 0) end
    -- A route through sea, lakes or wasteland would need transports: skipped.
    local overland = route ~= nil
    for _, p in ipairs(route or {}) do
      if not passable(provinces, p) then overland = false end
    end
    if overland and goal ~= me.province then steps[goal] = #route end
  end
  -- The provinces the core reads: the range's, the goals and where the army
  -- is going; not the whole map, which it would check and sort each time.
  local rows = {}
  local function row(id)
    local p = provinces[id]
    if p and not rows[id] then rows[id] = { id = id, owned_by_player = p.owner == player, occupied_by_hostile = occupied[id] == true } end
  end
  for id, list in pairs(edges) do
    row(id)
    for _, n in ipairs(list) do row(n) end
  end
  for goal in pairs(goals) do row(goal) end
  if #me.route > 0 then row(me.route[#me.route]) end
  local value = {
    session_id = session_id, snapshot_id = snapshot_id, day = day, complete = true, paused = false,
    army = { key = task.army, province = me.province, destination = me.route[#me.route], can_accept_orders = true },
    provinces = rows, range_edges = edges, enemies = enemies,
    exact_routes = {
      snapshot_id = snapshot_id,
      origins = { [me.province] = { complete = true, path_context = "harmony:" .. session_id .. ":" .. day .. ":" .. task.army, steps = steps } },
    },
  }
  return { value = value, members = members }
end

-- A move chosen on before may only go ahead if after still justifies it:
-- the same visible enemy still there in range, the province still an own
-- one under hostile occupation, or the center.
function M.target_valid(before, after, destination, center)
  if destination == center then return true end
  if not after.members[destination] then return false end
  local function lost(s)
    local p = s.value.provinces[destination]
    return p ~= nil and p.owned_by_player and p.occupied_by_hostile
  end
  if lost(before) and lost(after) then return true end
  local function enemies_at(s)
    local keys = {}
    for _, e in ipairs(s.value.enemies) do
      if e.province == destination and e.visible and e.legally_attackable then keys[e.key] = true end
    end
    return keys
  end
  local was = enemies_at(before)
  for key in pairs(enemies_at(after)) do
    if was[key] then return true end
  end
  return false
end

return M
