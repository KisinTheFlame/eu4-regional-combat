/* Composable native legal-route evidence. No hooks/RPC/pin, submissions or army writes.
 * Host verifies SHA256 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e,
 * owns session epochs, and calls synchronously on its verified UI thread after daily update.
 * Native routes minimize weighted cost: returned steps are selected-route hops, NOT shortest hops.
 * exact_routes is an UNBOUND partial DTO. Host supplies snapshot_id only after matching
 * world/day/army/context and covering every decision target plus return center in queried_goals.
 * complete=false deliberately prevents unqueried goals being classified as unreachable.
 */
function createNativeRoutesModule(module, config) {
  'use strict';
  const queryReadableRange = typeof createNativeMemoryQuery === 'function' ? createNativeMemoryQuery() : address => Process.findRangeByAddress(address);
  config = config || {};
  const path = module.path.replace(/\\/g, '/').toLowerCase();
  const verifiedPath = typeof config.verifiedModulePath === 'string' ? config.verifiedModulePath.replace(/\\/g, '/').toLowerCase() : null;
  if (Process.arch !== 'x64' || (!path.includes('/work/game-stage/') && path !== verifiedPath) || !path.endsWith('/eu4.exe'))
    throw Error('Native routes require the verified staged x64 module');
  const at = n => module.base.add(n), MAX_GOALS = 256, MAX_PROVINCES = 50000, MAX_MS = 5000;
  const fail = text => { throw Error(text); };
  let busy = false, poisoned = false, readSequence = 0;
  const MAX_READABLE_SPANS = 256;
  let readableSpans = null, readMetrics = null;
  const clearReadableSpans = () => { if (readableSpans) readableSpans.length = 0; };
  const metrics = () => readMetrics ? { ...readMetrics } : null;
  const ownedOutputHeaders = new Set();
  function readable(p, size) {
    if (p.isNull()) fail('Null memory span');
    const end = p.add(size); let cursor = p;
    if (end.compare(p) < 0) fail('Memory span overflow');
    while (cursor.compare(end) < 0) {
      if (readMetrics) readMetrics.spanChecks++;
      const cached = readableSpans && readableSpans.find(span => cursor.compare(span.base) >= 0 && cursor.compare(span.end) < 0);
      if (cached) {
        readMetrics.cacheHits++;
        cursor = cached.end.compare(end) < 0 ? cached.end : end;
        continue;
      }
      if (readMetrics) readMetrics.rangeQueries++;
      const r = queryReadableRange(cursor);
      if (!r || !r.protection.includes('r')) fail('Unreadable memory span');
      const limit = r.base.add(r.size);
      if (r.base.compare(cursor) > 0 || limit.compare(cursor) <= 0) fail('Invalid memory region');
      if (readableSpans && readableSpans.length < MAX_READABLE_SPANS) {
        readableSpans.push({ base: r.base, end: limit });
        readMetrics.peakCachedSpans = Math.max(readMetrics.peakCachedSpans, readableSpans.length);
      }
      cursor = limit.compare(end) < 0 ? limit : end;
    }
  }
  for (const [r, hex] of [
    [0x96c520, '4c 89 4c 24 20 48 89 54 24 10 48 89 4c 24 08 55'],
    [0x17394f0, 'e9 2b 45 02 00 cc cc cc cc cc cc cc cc cc cc cc']
  ]) {
    const wanted = hex.split(' ').map(x => parseInt(x, 16)); readable(at(r), wanted.length);
    const actual = new Uint8Array(at(r).readByteArray(wanted.length));
    if (wanted.some((x, i) => actual[i] !== x)) fail('Native route prefix mismatch');
  }
  const query = new NativeFunction(at(0x96c520), 'uint8',
    ['pointer', 'pointer', 'pointer', 'pointer', 'pointer', 'pointer', 'uint64', 'pointer'],
    { abi: 'win64', scheduling: 'exclusive', exceptions: 'steal' });
  const freeNode = new NativeFunction(at(0x17394f0), 'void', ['pointer', 'uint64'],
    { abi: 'win64', scheduling: 'exclusive', exceptions: 'steal' });
  function listView(list, forbidden) {
    // Frida can cloak Memory.alloc blocks from OS range queries. Only these
    // exact live 0x18-byte output headers are our allocations. Army headers and
    // every native heap node still require normal readable-span validation.
    if (!ownedOutputHeaders.has(list.toString())) readable(list, 0x18);
    const count = list.add(0x10).readS32(), head = list.readPointer(), tail = list.add(8).readPointer();
    if (count < 0 || count > MAX_PROVINCES) fail('Invalid path count');
    const nodes = [], ids = [], seen = new Set(); let node = head, previous = ptr(0);
    for (let i = 0; i < count; i++) {
      const key = node.toString();
      if (node.isNull() || seen.has(key) || (forbidden && forbidden.has(key))) fail('Path ownership/cycle invalid');
      readable(node, 0x20);
      if (!node.add(8).readPointer().equals(previous)) fail('Path previous link invalid');
      seen.add(key); nodes.push(node); ids.push(node.readS32()); previous = node; node = node.add(0x10).readPointer();
    }
    if (!node.isNull() || !tail.equals(previous)) fail('Path tail invalid');
    return { nodes, ids, signature: JSON.stringify([head.toString(), tail.toString(), count,
      list.add(0x14).readU8(), nodes.map((p, i) => [p.toString(), ids[i]])]) };
  }
  function release(list, forbidden) {
    // Query contract owns fresh output nodes. Validate the entire chain and exclude
    // original army-path nodes BEFORE any free. Unknown ownership is never guessed.
    const view = listView(list, forbidden);
    for (const node of view.nodes) freeNode(node, 0x20);
    list.writeByteArray(new Array(0x18).fill(0));
  }
  function context(army) {
    const world = at(0x233fe78).readPointer(); readable(world, 0x1e70); readable(army, 0x211);
    if (world.add(0x1e10).readU8() !== 0) fail('Daily update in progress');
    const tagOffset = world.add(0x1e66).readU8() === 7 && world.add(0x1e6f).readU8() !== 0 ? 0x1e68 : 0x1e60;
    const player = world.add(tagOffset).readU64().toString();
    if (world.add(tagOffset + 7).readU8() === 0 || world.add(tagOffset + 6).readU8() === 7 || world.add(tagOffset + 4).readS16() <= 0)
      fail('No controllable player');
    if (!army.readPointer().equals(at(0x1c42540)) || army.add(0xd0).readU64().toString() !== player)
      fail('Not the active player land army');
    const origin = army.add(0xe8).readPointer(); readable(origin, 0x28);
    const map = at(0x233fed8).readPointer(); readable(map, 0x700);
    const first = map.add(0x6f0).readPointer(), end = map.add(0x6f8).readPointer();
    if (!world.add(0x1ca8).readPointer().equals(first)) fail('World/map province array mismatch');
    const armyPath = listView(army.add(0x100));
    return { world, origin, map, first, end, armyPath, player, day: world.add(0x1dd0).readS32(),
      armyId: army.add(0x20).readU64().toString(), originId: origin.add(0x20).readS32(),
      signature: JSON.stringify([world.toString(), world.add(0x1dd0).readS32(), player, army.toString(),
        army.add(0x20).readU64().toString(), origin.toString(), origin.add(0x20).readS32(),
        army.add(0xf0).readPointer().toString(), army.add(0xf8).readPointer().toString(),
        army.add(0xc0).readPointer().toString(), army.add(0xc8).readPointer().toString(),
        [0x202, 0x203, 0x204, 0x207, 0x210].map(n => army.add(n).readU8()), armyPath.signature,
        map.toString(), first.toString(), end.toString()]) };
  }
  function readRoutes(input, consume) {
    let queryDiagnostic = null, rejectionCount = 0;
    const rejections = [];
    const bad = reason => ({ routes_complete: false, exact_routes: null, orders_permitted: false, reason, poisoned,
      query_diagnostic: queryDiagnostic, rejections, rejection_count: rejectionCount, read_metrics: metrics() });
    if (busy || poisoned) return bad(poisoned ? 'Reader quarantined after unsafe cleanup' : 'Reentrant route read');
    busy = true; const started = Date.now();
    readableSpans = []; readMetrics = { spanChecks: 0, rangeQueries: 0, cacheHits: 0, peakCachedSpans: 0 };
    try {
      if (!input || !Number.isSafeInteger(input.uiThreadId) || input.uiThreadId <= 0 || Process.getCurrentThreadId() !== input.uiThreadId)
        fail('Not on the verified UI thread');
      if (!Array.isArray(input.goals) || input.goals.length > MAX_GOALS || input.goals.some(x => !Number.isSafeInteger(x) || x <= 0 || x > 0x7fffffff))
        fail('Expected at most256 positive province IDs');
      if (consume !== undefined && (typeof consume !== 'function' || input.goals.length !== 1)) fail('Private submission requires one goal and synchronous callback');
      if (typeof input.armyId !== 'string' || !/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(input.armyId)) fail('Army ID must be an exact uint64 string');
      const hexId = /^0x/i.test(input.armyId);
      const digits = input.armyId.replace(/^0x/i, '').replace(/^0+/, '') || '0';
      if (hexId ? digits.length > 16 : digits.length > 20 || (digits.length === 20 && digits > '18446744073709551615')) fail('Army ID exceeds uint64');
      const expectedId = uint64(input.armyId); if (expectedId.toString() === '0') fail('Invalid army ID');
      const army = ptr(input.army), expectedWorld = ptr(input.world), initial = context(army);
      if (!initial.world.equals(expectedWorld) || army.add(0x20).readU64().compare(expectedId) !== 0) fail('World/army identity mismatch');
      const bytes = Number(initial.end.sub(initial.first).toString());
      if (initial.first.isNull() || initial.end.compare(initial.first) <= 0 || !Number.isSafeInteger(bytes) || bytes % 0x2e10 || bytes / 0x2e10 > MAX_PROVINCES)
        fail('Invalid province vector');
      readable(initial.first, bytes);
      const provinces = new Map();
      for (let i = 0; i < bytes / 0x2e10; i++) {
        const p = initial.first.add(i * 0x2e10), id = p.add(0x20).readS32();
        if (id < 0 || provinces.has(id)) fail('Invalid/duplicate province identity');
        provinces.set(id, p);
      }
      if (initial.originId <= 0 || !provinces.has(initial.originId) || !provinces.get(initial.originId).equals(initial.origin)) fail('Actual origin not in map');
      const goals = [...new Set(input.goals)];
      for (const id of goals) if (!provinces.has(id)) fail('Unknown goal province');
      const originalNodes = new Set(initial.armyPath.nodes.map(p => p.toString()));
      const steps = { [initial.originId]: 0 }, unreachable = [], results = [];
      const policy = Memory.alloc(8); policy.writePointer(at(0x1c3af98));
      const opts = Memory.alloc(0x48); opts.writeByteArray(new Array(0x48).fill(0));
      // D5D680's replace-from-current branch uses +09=0. +09=1 belongs to
      // append-from-existing-tail and consults existing path history differently.
      opts.add(8).writeU8(1); opts.add(12).writeS32(-1); opts.add(0x14).writeU64(uint64('0x2d2d2d'));
      const unchanged = () => {
        if (Process.getCurrentThreadId() !== input.uiThreadId || context(army).signature !== initial.signature) fail('Route context or army path changed');
        if (Date.now() - started > MAX_MS) fail('Route batch exceeded time budget');
      };
      for (const id of goals) {
        unchanged();
        const list = Memory.alloc(0x18); ownedOutputHeaders.add(list.toString()); list.writeByteArray(new Array(0x18).fill(0));
        queryDiagnostic = { goal: id, origin: initial.originId, policy_rva: 0x1c3af98, options_09: 0,
          options_40: 0, cleanup_confirmed: false };
        let consumed = false, consumedResult;
        try {
          let ok;
          try { ok = query(policy, army, initial.origin, provinces.get(id), list, opts, 0, ptr(0)) !== 0; }
          finally { clearReadableSpans(); }
          const route = listView(list, originalNodes);
          Object.assign(queryDiagnostic, { native_success: ok, path_length: route.ids.length, list_flags: list.add(0x14).readU8() });
          if (ok && (id === initial.originId ? route.ids.length !== 0 : !route.ids.length || route.ids.at(-1) !== id || route.ids[0] === initial.originId))
            fail('Successful route endpoint/origin invalid');
          let disallowed = null;
          if (ok) {
            for (let index = 0; index < route.ids.length; index++) {
              const nodeId = route.ids[index], province = provinces.get(nodeId);
              const nodeDiagnostic = { offending_province: nodeId, path_index: index,
                previous: index === 0 ? initial.originId : route.ids[index - 1], next: route.ids[index + 1] ?? null };
              delete queryDiagnostic.flags228; delete queryDiagnostic.flags229;
              if (!province || nodeId <= 0) { Object.assign(queryDiagnostic, nodeDiagnostic); fail('Unknown route province'); }
              const geometry = province.add(0x28).readPointer();
              // Record the failing node even if reading its geometry fails. A
              // corrupt/unreadable node must invalidate the whole batch.
              Object.assign(queryDiagnostic, nodeDiagnostic);
              readable(geometry, 0x22a);
              const flags228 = geometry.add(0x228).readU8(), flags229 = geometry.add(0x229).readU8();
              Object.assign(queryDiagnostic, { flags228, flags229 });
              if ((flags228 & 8) === 0 && !disallowed)
                disallowed = { ...queryDiagnostic, reason: 'chosen_route_non_land' };
            }
            if (!disallowed) steps[id] = route.ids.length;
          } else { if (id === initial.originId) fail('Native rejected actual origin'); unreachable.push(id); }
          if (disallowed) {
            // Never strip sea nodes or accept a remaining land prefix. This is
            // conservative rejection of the native SELECTED route, not proof
            // that no alternative all-land route exists.
            queryDiagnostic = disallowed; unreachable.push(id); rejectionCount++;
            if (rejections.length < 8) rejections.push(queryDiagnostic);
          }
          results.push({ province: id, reachable: ok && !disallowed, steps: ok && !disallowed ? route.ids.length : null,
            ...(disallowed ? { reason: disallowed.reason, native_reachable: true } : {}) });
          if (consume && ok && !disallowed) {
            unchanged();
            if (list.add(0x14).readU8() !== 0 || route.nodes.some(node => node.add(0x18).readU8() !== 0))
              fail('Temporary route has pending mutation/deletion');
            // The pointer never leaves this synchronous callback. Submission
            // copies it; this helper retains ownership and frees only proven
            // temporary nodes after the callback, excluding the installed path.
            try { consumedResult = consume({ list, ids: route.ids.slice(), origin: initial.originId, destination: id }); }
            finally { clearReadableSpans(); }
            if (consumedResult && typeof consumedResult.then === 'function') fail('Asynchronous route consumer forbidden');
            consumed = true;
          }
        } finally {
          try {
            const protectedNodes = new Set(originalNodes);
            for (const node of listView(army.add(0x100)).nodes) protectedNodes.add(node.toString());
            release(list, protectedNodes);
            queryDiagnostic.cleanup_confirmed = true;
          } catch (e) { poisoned = true; throw Error('Unsafe output cleanup: ' + String(e)); }
          finally { ownedOutputHeaders.delete(list.toString()); }
        }
        if (consumed) return { routes_complete: true, consumed: true, result: consumedResult,
          query_diagnostic: queryDiagnostic, poisoned, read_metrics: metrics() };
        unchanged();
      }
      unchanged();
      return { routes_complete: true, orders_permitted: false, world: initial.world.toString(), day: initial.day,
        armyId: initial.armyId, origin: initial.originId, queried_goals: goals, unreachable, results, rejections, rejection_count: rejectionCount,
        unchangedPath: true, read_metrics: metrics(), exact_routes: { complete: false,
          path_context: JSON.stringify(['native-0x96c520', initial.world.toString(), initial.day, initial.armyId, initial.originId,
            army.add(0xf0).readPointer().toString(), army.add(0xf8).readPointer().toString(), ++readSequence]), steps },
        evidence: { completeness: 'requested-goals-only; host must bind snapshot_id and certify goal coverage',
          admissibility: 'all nodes of native selected route must be land; rejected routes do not prove absence of an alternative land route',
          options: 'D5D680 replace-from-current: +08=1,+09=0,+0C=-1,+14=0x2d2d2d,+40=0; other fields zero',
          distance: 'native-weighted-route-hop-count; not shortest-hop distance', source: 'native-0x96c520' } };
    } catch (e) { return bad(String(e)); }
    finally { busy = false; ownedOutputHeaders.clear(); clearReadableSpans(); readableSpans = null; readMetrics = null; }
  }
  return Object.freeze({ readRoutes: input => readRoutes(input),
    withRoute: (input, consume) => readRoutes(input, consume),
    status: () => ({ busy, poisoned, maxGoals: MAX_GOALS, cachedReadableSpans: readableSpans ? readableSpans.length : 0, maxReadableSpans: MAX_READABLE_SPANS }) });
}
