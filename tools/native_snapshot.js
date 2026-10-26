/* Synchronous read-only composition. Load geography, targets and routes modules first.
 * Host verifies executable SHA, supplies a load-invalidated session and generation
 * resolver, and calls read exactly once from a stable verified game/UI-thread pump.
 * No hooks, RPC, pin, game writes, or order submissions. Unknown move eligibility
 * deliberately remains false even for an otherwise complete data snapshot.
 */
function createNativeSnapshot(module, config) {
  'use strict';
  const queryReadableRange = typeof createNativeMemoryQuery === 'function' ? createNativeMemoryQuery() : address => Process.findRangeByAddress(address);
  const at = r => module.base.add(r), MAX_PROVINCES = 50000, MAX_PATH = 50000, MAX_MS = 15000;
  if (Process.arch !== 'x64') throw Error('Snapshot requires x64');
  const geography = createGeographyReader(module.base), targets = createTargetReader(module.base);
  const routes = createNativeRoutesModule(module, config);
  const prefix = '40 53 48 83 ec 20 80 79 48 00 48 8b d9 74 0e'.split(' ').map(x => parseInt(x, 16));
  const actual = new Uint8Array(at(0x7e01b0).readByteArray(prefix.length));
  if (prefix.some((x, i) => x !== actual[i])) throw Error('Pause predicate prefix mismatch');
  const isPaused = new NativeFunction(at(0x7e01b0), 'uint8', ['pointer'],
    { abi: 'win64', scheduling: 'exclusive', exceptions: 'steal' });
  let busy = false, readableRegions = [], recentRegion = null, memoryMetrics = null;
  const fail = s => { throw Error(s); };
  function boundedRouteDiagnostic(value) {
    if (!value || typeof value !== 'object') return null;
    const result = {};
    for (const key of ['goal', 'origin', 'policy_rva', 'options_09', 'options_40', 'path_length', 'list_flags',
      'offending_province', 'path_index', 'previous', 'next', 'flags228', 'flags229'])
      if (value[key] === null || Number.isSafeInteger(value[key])) result[key] = value[key];
    for (const key of ['native_success', 'cleanup_confirmed']) if (typeof value[key] === 'boolean') result[key] = value[key];
    if (typeof value.reason === 'string') result.reason = value.reason.slice(0, 128);
    return result;
  }
  function id64(value, allowZero = false) {
    if (typeof value === 'number') { if (!Number.isSafeInteger(value) || value < 0) fail('Inexact identity'); value = String(value); }
    if (typeof value !== 'string' || !/^(0x[0-9a-f]+|[0-9]+)$/i.test(value)) fail('Invalid uint64 identity');
    const hex = /^0x/i.test(value), digits = value.replace(/^0x/i, '').replace(/^0+/, '') || '0';
    if (hex ? digits.length > 16 : digits.length > 20 || (digits.length === 20 && digits > '18446744073709551615')) fail('Identity overflow');
    const result = uint64(value).toString(); if (!allowZero && result === '0') fail('Zero identity'); return result;
  }
  function readable(p, bytes) {
    if (memoryMetrics) memoryMetrics.readable_calls++;
    if (p.isNull()) fail('Null snapshot pointer');
    const end = p.add(bytes); let next = p;
    if (end.compare(p) < 0) fail('Snapshot span overflow');
    while (next.compare(end) < 0) {
      let region = recentRegion;
      if (!region || next.compare(region.base) < 0 || next.compare(region.end) >= 0) {
        let low = 0, high = readableRegions.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (readableRegions[middle].base.compare(next) <= 0) low = middle + 1;
          else high = middle;
        }
        region = low ? readableRegions[low - 1] : null;
        if (!region || next.compare(region.end) >= 0) {
          if (memoryMetrics) memoryMetrics.region_queries++;
          const queried = queryReadableRange(next);
          if (!queried || !queried.protection.includes('r')) fail('Unreadable snapshot memory');
          region = { base: queried.base, end: queried.base.add(queried.size) };
          readableRegions.splice(low, 0, region);
        }
        recentRegion = region;
      }
      const limit = region.end; if (limit.compare(next) <= 0) fail('Invalid snapshot region');
      next = limit.compare(end) < 0 ? limit : end;
    }
  }
  function fowKey(f, sessionId, world, player, day) {
    if (!f || f.confirmed !== true || f.inProgress !== false || f.fresh !== true || f.source !== 'native-0x8275e0-onLeave' ||
      f.sessionId !== sessionId || f.world !== world || id64(f.player) !== id64(player) || f.day !== day ||
      !Number.isSafeInteger(f.epoch) || f.epoch < 1 || !Number.isSafeInteger(f.revision) || f.revision < 0) fail('Invalid FOW certificate');
    return JSON.stringify([f.sessionId, f.world, id64(f.player), f.day, f.epoch, f.revision]);
  }
  function armyState(army) {
    const world = at(0x233fe78).readPointer(); readable(world, 0x1e70); readable(army, 0x240);
    if (world.add(0x1e10).readU8() !== 0) fail('Daily update active');
    if (!army.readPointer().equals(at(0x1c42540))) fail('Unsupported army class');
    const offset = world.add(0x1e66).readU8() === 7 && world.add(0x1e6f).readU8() !== 0 ? 0x1e68 : 0x1e60;
    const player = world.add(offset).readU64().toString();
    if (world.add(offset + 7).readU8() === 0 || world.add(offset + 6).readU8() === 7 || world.add(offset + 4).readS16() <= 0 || army.add(0xd0).readU64().toString() !== player)
      fail('Not current player army');
    const origin = army.add(0xe8).readPointer(); readable(origin, 0x28);
    const province = origin.add(0x20).readS32(); if (province <= 0) fail('Invalid army origin');
    const path = army.add(0x100), count = path.add(0x10).readS32();
    if (count < 0 || count > MAX_PATH) fail('Invalid army path count');
    const nodes = [], seen = new Set(); let node = path.readPointer(), previous = ptr(0), destination = null;
    for (let i = 0; i < count; i++) {
      if (node.isNull() || seen.has(node.toString())) fail('Invalid army path chain');
      readable(node, 0x20); if (!node.add(8).readPointer().equals(previous)) fail('Invalid army path link');
      destination = node.readS32(); if (destination <= 0) fail('Invalid path province');
      nodes.push([node.toString(), destination]); seen.add(node.toString()); previous = node; node = node.add(0x10).readPointer();
    }
    if (!node.isNull() || !path.add(8).readPointer().equals(previous)) fail('Invalid path tail');
    const begin = army.add(0x30).readPointer(), end = army.add(0x38).readPointer(), size = Number(end.sub(begin).toString());
    if (end.compare(begin) < 0 || !Number.isSafeInteger(size) || size % 8 || size / 8 > 100000) fail('Invalid own regiment vector');
    if (size) readable(begin, size);
    const manager = world.add(0x1e00).readPointer(); readable(manager, 0x420);
    if (!manager.readPointer().equals(at(0x1cb8460))) fail('Unsupported manager for pause');
    const pause = manager.add(0x418).readPointer(); readable(pause, 0x58);
    if (!pause.add(0x50).readPointer().equals(manager)) fail('Pause owner changed');
    const paused = isPaused(pause) !== 0;
    const armyId = army.add(0x20).readU64().toString(), day = world.add(0x1dd0).readS32();
    const inBattle = !army.add(0xc0).readPointer().isNull(), retreating = army.add(0x203).readU8() !== 0 || army.add(0x204).readU8() !== 0;
    const locked = army.add(0x202).readU8() !== 0, exiled = army.add(0x207).readU8() !== 0;
    return { world: world.toString(), player, day, armyId, province, destination, paused,
      inBattle, retreating, locked, exiled, nonempty: size > 0,
      signature: JSON.stringify([world.toString(), day, player, armyId, army.toString(), origin.toString(), province,
        destination, nodes, path.add(0x14).readU8(), army.add(0xf0).readPointer().toString(), army.add(0xf8).readPointer().toString(),
        army.add(0xc0).readPointer().toString(), army.add(0xc8).readPointer().toString(), inBattle, retreating, locked, exiled,
        begin.toString(), end.toString(), manager.toString(), pause.toString(), paused]) };
  }
  function read(input) {
    let routeDiagnostic = null;
    const started = Date.now(), timing = {}, metrics = { readable_calls: 0, region_queries: 0 };
    let phase = 'entry', phaseStarted = started;
    const timingProof = () => ({ ...timing, [phase]: (timing[phase] || 0) + Date.now() - phaseStarted, total: Date.now() - started });
    const nextPhase = name => { const now = Date.now(); timing[phase] = (timing[phase] || 0) + now - phaseStarted; phase = name; phaseStarted = now; };
    const failed = (reason, failurePhase) => ({ snapshot_complete: false, snapshot: null, orders_permitted: false, reason,
      phase: failurePhase, route_diagnostic: routeDiagnostic, evidence: { timing_ms: timingProof(), memory_queries: { ...metrics } } });
    if (busy) return failed('Reentrant snapshot', 'entry');
    busy = true; readableRegions = []; recentRegion = null; memoryMetrics = metrics;
    try {
      if (!input || !Number.isSafeInteger(input.uiThreadId) || input.uiThreadId <= 0 || input.uiThreadId !== Process.getCurrentThreadId()) fail('Unverified UI thread');
      if (typeof input.sessionId !== 'string' || !input.sessionId || input.sessionId.length > 256 || typeof input.getFowState !== 'function') fail('Missing session/FOW binding');
      if (!Number.isSafeInteger(input.center) || input.center <= 0 || !Number.isSafeInteger(input.radius) || input.radius < 0 || input.radius > 1000000) fail('Invalid region configuration');
      const sessionId = input.sessionId, snapshotId = id64(input.snapshotId), armyId = id64(input.armyId), army = ptr(input.army);
      const ownGeneration = id64(input.armyGeneration, true);
      const initial = armyState(army);
      if (initial.world !== ptr(input.world).toString() || initial.armyId !== armyId) fail('Initial world/army mismatch');
      const certificate = fowKey(input.fow, sessionId, initial.world, initial.player, initial.day);
      const stable = () => {
        if (input.sessionId !== sessionId || Process.getCurrentThreadId() !== input.uiThreadId || armyState(army).signature !== initial.signature) fail('Snapshot context changed');
        if (fowKey(input.getFowState(), sessionId, initial.world, initial.player, initial.day) !== certificate) fail('Snapshot FOW changed');
        if (Date.now() - started > MAX_MS) fail('Composite snapshot time budget exceeded');
      };
      const match = result => {
        if (!result || result.world !== initial.world || result.day !== initial.day || id64(result.armyId) !== armyId || result.origin !== initial.province ||
          (result.player !== undefined && id64(result.player) !== initial.player)) fail('Reader snapshot mismatch');
      };
      stable(); nextPhase('geography'); const geo = geography.read({ army, uiThreadId: input.uiThreadId, center: input.center, radius: input.radius });
      if (geo.geography_complete !== true) fail('Geography incomplete'); match(geo); stable();
      nextPhase('composition'); const provinces = new Map();
      if (!Array.isArray(geo.provinces) || geo.provinces.length > MAX_PROVINCES) fail('Province coverage mismatch');
      for (const p of geo.provinces) {
        if (!Number.isSafeInteger(p.id) || p.id <= 0 || provinces.has(p.id) || typeof p.owned_by_player !== 'boolean') fail('Invalid geography province');
        provinces.set(p.id, { id: p.id, owned_by_player: p.owned_by_player, occupied_by_hostile: false });
      }
      if (!provinces.has(input.center) || !provinces.has(initial.province) || (initial.destination !== null && !provinces.has(initial.destination))) fail('Army/region outside province coverage');
      const adjacency = new Map(), edges = [];
      if (!Array.isArray(geo.range_edges) || geo.range_edges.length > 1000000) fail('Invalid range graph');
      for (const edge of geo.range_edges) {
        if (!Array.isArray(edge) || edge.length !== 2 || !provinces.has(edge[0]) || !provinces.has(edge[1])) fail('Invalid range edge');
        if (!adjacency.has(edge[0])) adjacency.set(edge[0], []); adjacency.get(edge[0]).push(edge[1]); edges.push([edge[0], edge[1]]);
      }
      const distances = new Map([[input.center, 0]]), queue = [input.center];
      for (let i = 0; i < queue.length; i++) {
        const p = queue[i], depth = distances.get(p); if (depth >= input.radius) continue;
        for (const n of adjacency.get(p) || []) if (!distances.has(n)) { distances.set(n, depth + 1); queue.push(n); }
      }
      nextPhase('targets');
      const target = targets.read({ army, uiThreadId: input.uiThreadId, sessionId, fow: input.fow, getFowState: input.getFowState,
        scope: { ids: [...distances.keys()], provinces: geo.provinces, world: initial.world, day: initial.day,
          player: initial.player, armyId, origin: initial.province } });
      if (target.targets_complete !== true || target.sessionId !== sessionId) fail('Targets incomplete'); match(target); stable();
      if (!Array.isArray(target.scope_ids) || target.scope_ids.length !== distances.size ||
          new Set(target.scope_ids).size !== distances.size || target.scope_ids.some(id => !distances.has(id))) fail('Target scope coverage mismatch');
      nextPhase('composition');
      if (!Array.isArray(target.provinces) || target.provinces.length !== provinces.size) fail('Province coverage mismatch');
      const targetIds = new Set();
      for (const p of target.provinces) {
        if (!p || targetIds.has(p.id) || !provinces.has(p.id) || typeof p.occupied_by_hostile !== 'boolean' ||
            p.owned_by_player !== provinces.get(p.id).owned_by_player) fail('Province coverage/ownership changed between readers');
        if (!distances.has(p.id) && p.occupied_by_hostile) fail('Unscanned outside-scope occupation');
        targetIds.add(p.id); provinces.get(p.id).occupied_by_hostile = p.occupied_by_hostile;
      }
      const goals = new Set([input.center, initial.province]), enemies = [], enemyIds = new Set();
      if (!Array.isArray(target.enemies) || target.enemies.length > 100000) fail('Invalid enemy coverage');
      for (const e of target.enemies) {
        if (!e || e.visible !== true || typeof e.legally_attackable !== 'boolean' || !distances.has(e.province)) fail('Invalid visible enemy');
        const id = id64(e.key.id); if (enemyIds.has(id)) fail('Duplicate enemy identity'); enemyIds.add(id);
        if (typeof input.resolveEnemyGeneration !== 'function' && input.sessionScopedIds !== true) fail('Host enemy-generation policy required');
        const generation = typeof input.resolveEnemyGeneration === 'function' ? id64(input.resolveEnemyGeneration(id, sessionId), true) : '0';
        enemies.push({ key: { id, generation }, province: e.province, visible: true, legally_attackable: e.legally_attackable });
        if (e.legally_attackable && distances.has(e.province)) goals.add(e.province);
      }
      for (const p of provinces.values()) if (p.owned_by_player && p.occupied_by_hostile && distances.has(p.id)) goals.add(p.id);
      if (input.currentTarget !== null && input.currentTarget !== undefined) {
        const targetProvince = typeof input.currentTarget === 'number' ? input.currentTarget : input.currentTarget.province;
        if (!Number.isSafeInteger(targetProvince) || !provinces.has(targetProvince)) fail('Invalid current target'); goals.add(targetProvince);
      }
      if (goals.size > 256) fail('Too many route goals; no unqueried target may be marked unreachable');
      nextPhase('routes'); const route = routes.readRoutes({ army, armyId, world: ptr(initial.world), uiThreadId: input.uiThreadId, goals: [...goals] });
      const routeRejections = Array.isArray(route.rejections) ? route.rejections.slice(0, 8).map(boundedRouteDiagnostic).filter(Boolean) : [];
      if (route.routes_complete !== true || route.unchangedPath !== true || !route.exact_routes) {
        routeDiagnostic = { reason: String(route.reason || 'Incomplete route result').slice(0, 512), poisoned: route.poisoned === true,
          query: boundedRouteDiagnostic(route.query_diagnostic), rejections: routeRejections };
        fail('Native route evidence incomplete: ' + routeDiagnostic.reason + '; poisoned=' + routeDiagnostic.poisoned);
      }
      match(route); stable();
      const queried = new Set(route.queried_goals), unreachable = new Set(route.unreachable), steps = route.exact_routes.steps;
      if (!Array.isArray(route.queried_goals) || !Array.isArray(route.unreachable) || route.queried_goals.length !== goals.size ||
        [...unreachable].some(x => !goals.has(x)) || queried.size !== goals.size || [...goals].some(x => !queried.has(x)) || typeof route.exact_routes.path_context !== 'string' || !route.exact_routes.path_context || route.exact_routes.path_context.length > 4096)
        fail('Native route coverage mismatch');
      if (steps[initial.province] !== 0) fail('Missing zero origin route');
      for (const id of goals) {
        const reachable = Object.prototype.hasOwnProperty.call(steps, id);
        if (reachable === unreachable.has(id) || (reachable && (!Number.isSafeInteger(steps[id]) || steps[id] < 0 || (id !== initial.province && steps[id] === 0)))) fail('Ambiguous native route result');
      }
      for (const id of Object.keys(steps)) if (!goals.has(Number(id))) fail('Unexpected native route goal');
      nextPhase('final'); stable();
      const snapshot = { session_id: sessionId, snapshot_id: snapshotId, day: initial.day, complete: true, paused: initial.paused,
        army: { key: { id: armyId, generation: ownGeneration }, province: initial.province, destination: initial.destination,
          in_battle: initial.inBattle, retreating: initial.retreating, movement_locked: initial.locked, can_accept_orders: false },
        provinces: [...provinces.values()], range_edges: edges, enemies,
        routes: { snapshot_id: snapshotId, complete: true, path_context: route.exact_routes.path_context, steps: { ...steps } } };
      return { snapshot_complete: true, snapshot, orders_permitted: false, range: [...distances.keys()],
        evidence: { timing_ms: timingProof(), memory_queries: { ...metrics },
          reader_metrics: { geography: geo.count || null, targets: target.count || null, routes: route.read_metrics || null },
          pause: 'native-0x7e01b0', own_target_scan_eligible: initial.nonempty && !initial.exiled && target.attacker_eligible === true,
          order_eligibility: 'unresolved unified native predicate; can_accept_orders forced false',
          army_flags: 'verified land offsets C0/202/203/204', destination: 'validated actual path tail',
          routes: 'complete for every current decision candidate plus current target and return center',
          route_admissibility: 'native selected routes containing non-land nodes are excluded; an alternative land route may exist',
          route_rejections: routeRejections, route_rejection_count: Number.isSafeInteger(route.rejection_count) ? route.rejection_count : routeRejections.length,
          distance: 'native weighted-route hops, not minimum hops', geography: 'land/strait/access BFS; forts ignored',
          generation: typeof input.resolveEnemyGeneration === 'function' ? 'host supplied per session; no inferred pointer-based generation' :
            'explicit sessionScopedIds prototype policy: enemy generation0; intra-session native-ID reuse unverified; orders forbidden', fow: JSON.parse(certificate) } };
    } catch (e) { return failed(String(e), phase); }
    finally { busy = false; readableRegions = []; recentRegion = null; memoryMetrics = null; }
  }
  return Object.freeze({ read, status: () => ({ busy, routes: routes.status() }) });
}
