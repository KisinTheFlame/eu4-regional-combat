-- Builds the decision core's world snapshot from Harmony capabilities:
-- the geographic range under the army's access rights, own provinces under
-- hostile occupation, visible attackable enemies, and the game's own routes.
-- What the game will not answer yet (not_ready) is an error: the caller
-- tries again a little later.
local M = {}

-- Neighbors never change in a session; provinces, access answers and ranges
-- are kept for one game day: what a day asked for again is not asked of the
-- game again.
local neighbors_of, kept_day, rows, ranges, access_by_bucket = {}, nil, {}, {}, {}

-- A new session: what was kept belongs to the old one.
function M.reset()
  neighbors_of, kept_day, rows, ranges, access_by_bucket = {}, nil, {}, {}, {}
end

-- A date as a day number that grows with it (the game has no leap years).
local MONTH = { 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334 }
function M.day(date)
  return date.year * 365 + MONTH[date.month] + date.day
end

local function must(value, err, what)
  if err then error((what and what .. ": " or "") .. err.code .. ": " .. err.message, 0) end
  return value
end

local function neighbors(game, id)
  local list = neighbors_of[id]
  if not list then
    list = {}
    for _, n in ipairs(must(game.province.neighbors(id))) do
      list[#list + 1] = { province = n.province, strait = n.strait == true }
    end
    neighbors_of[id] = list
  end
  return list
end

local function today(day)
  if kept_day ~= day then kept_day, rows, ranges, access_by_bucket = day, {}, {}, {} end
end

local function access_cache(bucket)
  local c = access_by_bucket[bucket]
  if not c then
    c = { enterable = {}, strait = {} }
    access_by_bucket[bucket] = c
  end
  return c
end

-- Whether `army` (in access bucket `bucket`) may take `edge` from `from`.
-- For non-strait land edges, can_step depends only on the destination province,
-- so one answer per destination serves every non-strait neighbor that day.
-- Straits are cached per directed edge because blockades depend on the strait.
local function can_step_cached(game, army, bucket, from, edge)
  local to = edge.province
  local c = access_cache(bucket)
  if edge.strait then
    if c.enterable[to] == false then return false end
    local key = from .. ":" .. to
    local ok = c.strait[key]
    if ok == nil then
      ok = must(game.army.can_step(army, from, to)) == true
      c.strait[key] = ok
      if ok then c.enterable[to] = true end
    end
    return ok
  end
  local ok = c.enterable[to]
  if ok == nil then
    ok = must(game.army.can_step(army, from, to)) == true
    c.enterable[to] = ok
  end
  return ok
end

local function blocked_by(army, what)
  for _, b in ipairs(army.blocked or {}) do
    if b == what then return true end
  end
  return false
end

function M.is_exiled(army)
  return blocked_by(army, "exiled")
end

-- The provinces numbered in ids (a set), by number, among those kept for
-- the day; the ones not kept yet asked for in one call. A number that
-- names no province is kept as false.
function M.provinces(game, day, ids)
  today(day)
  local missing = {}
  for id in pairs(ids) do
    if rows[id] == nil then missing[#missing + 1] = id end
  end
  if #missing > 0 then
    for _, p in ipairs(must(game.province.list({ provinces = missing }))) do rows[p.id] = p end
    for _, id in ipairs(missing) do
      if rows[id] == nil then rows[id] = false end
    end
  end
  return rows
end

local function passable(provinces, id)
  local p = provinces[id]
  return p and p.kind == "land"
end

-- Provinces within radius steps of center over edges (a table of lists,
-- or a function giving a province's list), by their fewest steps.
function M.members(center, radius, edges)
  local next_of = type(edges) == "function" and edges or function(id) return edges[id] or {} end
  local seen, queue, first = { [center] = 0 }, { center }, 1
  while queue[first] do
    local node = queue[first]
    first = first + 1
    if seen[node] < radius then
      for _, next in ipairs(next_of(node)) do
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
-- steps it may take among the provinces within radius, and the members with
-- their fewest steps. Kept for the day per army (and exiled state) and center
-- as an incrementally expanded BFS tree, so smaller radii slice without
-- querying the game again and larger radii continue from the frontier.
function M.range(game, day, army, origin, center, radius, exiled)
  local provinces = M.provinces(game, day, { [center] = true, [origin] = true })
  if not passable(provinces, center) or not passable(provinces, origin) then
    error("center or army location is not passable land", 0)
  end
  if exiled == nil then
    local a = must(game.army.get(army))
    exiled = blocked_by(a, "exiled")
  end
  -- Keyed per army (not shared across armies) because EU4's can_enter and
  -- strait_open depend on per-army state (conquistadors, condottieri military
  -- tag, previous-province exemptions) in addition to exiled status.
  local bucket = army .. ":" .. (exiled and "exiled" or "normal")
  local key = bucket .. ":" .. center
  local entry = ranges[key]
  if not entry then
    entry = { max_radius = 0, dist = { [center] = 0 }, edges = {}, frontier = { center }, exhausted = false }
    ranges[key] = entry
  end
  while entry.max_radius < radius and not entry.exhausted do
    -- Stage one BFS level locally and commit only once the whole level
    -- succeeds, so a transient error (e.g. not_ready) never corrupts entry.
    local level_dist, level_edges, next_frontier = {}, {}, {}
    local next_d = entry.max_radius + 1
    for _, id in ipairs(entry.frontier) do
      local list = {}
      for _, edge in ipairs(neighbors(game, id)) do
        local n = edge.province
        if entry.dist[n] == nil and level_dist[n] == nil and can_step_cached(game, army, bucket, id, edge) then
          list[#list + 1] = n
          level_dist[n] = next_d
          next_frontier[#next_frontier + 1] = n
        end
      end
      level_edges[id] = list
    end
    for id, d in pairs(level_dist) do entry.dist[id] = d end
    for id, list in pairs(level_edges) do entry.edges[id] = list end
    entry.frontier = next_frontier
    entry.max_radius = next_d
    if #next_frontier == 0 then entry.exhausted = true end
  end
  local edges, members = {}, {}
  for id, d in pairs(entry.dist) do
    if d <= radius then
      members[id] = d
      if d < radius and entry.edges[id] then edges[id] = entry.edges[id] end
    end
  end
  return edges, members
end

-- Everything the decision core needs for one task, or an error saying why
-- it cannot decide now.
function M.snapshot(game, session_id, snapshot_id, task, current_target)
  local session = must(game.session.get())
  if must(game.time.get()).paused then error("paused", 0) end
  local me = must(game.army.get(task.army))
  if #me.blocked > 0 then error("the army cannot take orders now: " .. table.concat(me.blocked, ", "), 0) end
  local day = M.day(session.date)
  local edges, members = M.range(game, day, task.army, me.province, task.center, task.radius, false)
  local wanted = { [me.province] = true, [task.center] = true }
  for id in pairs(members) do wanted[id] = true end
  if #me.route > 0 then wanted[me.route[#me.route]] = true end
  if current_target then wanted[current_target] = true end
  local provinces = M.provinces(game, day, wanted)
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
  local routes, on_routes = {}, {}
  for goal in pairs(goals) do
    local route, err = game.army.route_to(task.army, goal)
    if err and err.code == "not_ready" then error("route to " .. goal .. ": " .. err.message, 0) end
    routes[goal] = route
    for _, p in ipairs(route or {}) do on_routes[p] = true end
  end
  provinces = M.provinces(game, day, on_routes)
  local steps = { [me.province] = 0 }
  for goal, route in pairs(routes) do
    -- A route through sea, lakes or wasteland would need transports: skipped.
    local overland = true
    for _, p in ipairs(route) do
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
  return {
    session_id = session_id, snapshot_id = snapshot_id, day = day, complete = true, paused = false,
    army = { key = task.army, province = me.province, destination = me.route[#me.route], can_accept_orders = true },
    provinces = rows, range_edges = edges, enemies = enemies,
    exact_routes = {
      snapshot_id = snapshot_id,
      origins = { [me.province] = { complete = true, path_context = "harmony:" .. session_id .. ":" .. day .. ":" .. task.army, steps = steps } },
    },
  }
end

return M
