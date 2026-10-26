/* Concatenate before the staged preview script. This is the only global binding.
 * Caller verifies EXE SHA256 and calls read ONLY from its known UI/game-thread pump.
 * No hooks, RPC exports, orders, routes, enemy scan, or game memory writes here.
 * Native access queries can increment engine diagnostics / initialize TLS.
 */
function createGeographyReader(base) {
  'use strict';
  const queryReadableRange = typeof createNativeMemoryQuery === 'function' ? createNativeMemoryQuery() : address => Process.findRangeByAddress(address);
  const at = rva => base.add(rva);
  const NULL = ptr(0);
  const MAX_PROVINCES = 50000, MAX_ID = 1000000, MAX_EDGES = 1000000, MAX_MS = 5000;
  const prefixes = [
    [0x1a2280, '48 89 5c 24 08 48 89 6c 24 10 56 57 41 56 48 83'],
    [0x1a8d20, '48 89 5c 24 08 57 48 83 ec 20 48 8b da 48 8b f9'],
    [0x96f650, '48 89 5c 24 10 48 89 6c 24 18 48 89 74 24 20 48']
  ];
  // Valid only for one synchronous read. Most province objects and geometry
  // records share a handful of allocation regions; querying the OS per field
  // turns a bounded map walk into thousands of unnecessary native crossings.
  let readableRegions = [], recentRegion = null, currentMetrics = null;
  function fail(message) { throw Error('Geography: ' + message); }
  function readable(address, size) {
    if (currentMetrics) ++currentMetrics.readableCalls;
    const spanError = (message, cursor, range) => fail(message + ' ' + JSON.stringify({
      address: address.toString(), size, cursor: cursor ? cursor.toString() : null,
      region: range ? { base: range.base.toString(), size: range.size,
        end: range.end ? range.end.toString() : undefined, protection: range.protection } : null
    }));
    if (!Number.isSafeInteger(size) || size < 0 || address.isNull()) spanError('Invalid memory span', address, null);
    const end = address.add(size);
    if (end.compare(address) < 0) spanError('Memory span overflow', address, null);
    let cursor = address;
    while (cursor.compare(end) < 0) {
      let cached = recentRegion;
      if (!cached || cursor.compare(cached.base) < 0 || cursor.compare(cached.end) >= 0) {
        let low = 0, high = readableRegions.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (readableRegions[middle].base.compare(cursor) <= 0) low = middle + 1;
          else high = middle;
        }
        cached = low ? readableRegions[low - 1] : null;
        if (!cached || cursor.compare(cached.end) >= 0) {
          if (currentMetrics) ++currentMetrics.regionQueries;
          const range = queryReadableRange(cursor);
          if (!range || !range.protection.includes('r')) spanError('Unreadable memory span', cursor, range);
          cached = { base: range.base, end: range.base.add(range.size) };
          readableRegions.splice(low, 0, cached);
        }
        recentRegion = cached;
      }
      const next = cached.end;
      if (next.compare(cursor) <= 0) spanError('Invalid memory range', cursor, cached);
      cursor = next.compare(end) < 0 ? next : end;
    }
  }
  function countSpan(first, end, stride, max, label) {
    if (end.compare(first) < 0) fail(label + ' reversed');
    const bytes = Number(end.sub(first).toString());
    if (!Number.isSafeInteger(bytes) || bytes % stride !== 0 || bytes / stride > max) fail(label + ' bounds');
    if (bytes) readable(first, bytes);
    return bytes / stride;
  }
  if (Process.arch !== 'x64') fail('Requires Windows x64');
  for (const [rva, text] of prefixes) {
    const expected = text.split(' ').map(x => parseInt(x, 16));
    readable(at(rva), expected.length);
    const actual = new Uint8Array(at(rva).readByteArray(expected.length));
    if (expected.some((x, i) => actual[i] !== x)) fail('Prefix mismatch ' + rva.toString(16));
  }
  readableRegions = []; recentRegion = null;
  const options = { abi: 'win64', scheduling: 'exclusive', exceptions: 'steal' };
  const haveAccess = new NativeFunction(at(0x1a2280), 'uint8',
    ['pointer', 'pointer', 'uint8', 'uint8', 'uint8', 'uint64', 'pointer', 'uint8', 'pointer'], options);
  const getMilitaryTag = new NativeFunction(at(0x1a8d20), 'pointer', ['pointer', 'pointer'], options);
  const isStraitBlocked = new NativeFunction(at(0x96f650), 'uint8', ['uint64', 'pointer'], options);
  let busy = false, reads = 0, last = null;
  function decodeTag(address) {
    return { value: address.readU64(), index: address.add(4).readS16(),
      kind: address.add(6).readU8(), valid: address.add(7).readU8() !== 0 };
  }
  function tagAt(address) {
    readable(address, 8);
    return decodeTag(address);
  }
  function ownedTagAt(address) {
    // Only the live Memory.alloc(8) buffers below may enter this helper.
    // Frida hides its own allocations from Process.findRangeByAddress; they
    // remain readable through their retained NativePointer until this read ends.
    try { return decodeTag(address); }
    catch (e) { fail('Cannot read owned Tag buffer ' + address.toString() + ': ' + String(e)); }
  }
  function active() {
    const world = at(0x233fe78).readPointer();
    readable(world, 0x23a7);
    // Manager/UI frames can be nested inside the native daily update. Matching
    // the thread alone is insufficient to establish a stable snapshot boundary.
    if (world.add(0x1e10).readU8() !== 0) fail('Daily update is in progress');
    const offset = world.add(0x1e66).readU8() === 7 && world.add(0x1e6f).readU8() !== 0 ? 0x1e68 : 0x1e60;
    const player = tagAt(world.add(offset));
    if (!player.valid || player.kind === 7 || player.index <= 0) fail('No controllable player tag');
    const countryManager = at(0x233d8d0).readPointer();
    readable(countryManager, 0x120);
    const countries = countryManager.add(0x118).readPointer();
    const slot = countries.add(player.index * 8);
    readable(slot, 8);
    const country = slot.readPointer();
    readable(country, 0x28);
    if (country.add(0x20).readU64().compare(player.value) !== 0) fail('Player country/tag mismatch');
    return { world, player, country, countries, day: world.add(0x1dd0).readS32() };
  }
  function read(input) {
    if (busy) fail('Reentrant read; phase=entry; metrics=' + JSON.stringify(currentMetrics));
    const started = Date.now();
    const metrics = { nativeAccessCalls: 0, nativeStraitCalls: 0, nativeTagCalls: 0,
      provinceCount: 0, landCount: 0, accessAllowedCount: 0, adjacencyCount: 0, edgeCount: 0,
      readableCalls: 0, regionQueries: 0 };
    let phase = 'entry';
    let diagnostic = null;
    readableRegions = []; recentRegion = null; currentMetrics = metrics;
    busy = true;
    try {
      if (!input || !Number.isInteger(input.uiThreadId) || input.uiThreadId <= 0 ||
          Process.getCurrentThreadId() !== input.uiThreadId) fail('Caller must supply its confirmed UI thread ID');
      if (!!input.panel === !!input.army) fail('Supply exactly one of panel or army');
      const scoped = input.center !== undefined || input.radius !== undefined;
      if (scoped && (!Number.isSafeInteger(input.center) || input.center <= 0 ||
          !Number.isSafeInteger(input.radius) || input.radius < 0 || input.radius > 1000000)) fail('Invalid geographic query scope');
      phase = 'world-and-army';
      const initial = active();
      let army;
      if (input.panel) { readable(input.panel, 0x48); army = input.panel.add(0x40).readPointer(); }
      else { army = input.army; }
      readable(army, 0x240);
      const vtable = army.readPointer();
      if (!vtable.equals(at(0x1c42540)) || !vtable.add(0x120).readPointer().equals(at(0x1a2280)) ||
          !vtable.add(0x138).readPointer().equals(at(0x1a8d20))) fail('Unsupported army vtable');
      const armyId = army.add(0x20).readU64();
      if (armyId.toString() === '0') fail('Invalid army ID');
      const owner = tagAt(army.add(0xd0));
      if (!owner.valid || owner.value.compare(initial.player.value) !== 0) fail('Army is not owned by current player');
      const originPointer = army.add(0xe8).readPointer();
      readable(originPointer, 0x30);
      const origin = originPointer.add(0x20).readS32();
      const map = at(0x233fed8).readPointer();
      readable(map, 0x700);
      const first = map.add(0x6f0).readPointer(), end = map.add(0x6f8).readPointer();
      const count = countSpan(first, end, 0x2e10, MAX_PROVINCES, 'Province vector');
      if (!count) fail('Empty province vector');
      if (!initial.world.add(0x1ca8).readPointer().equals(first)) fail('World/map province base mismatch');
      metrics.provinceCount = count;
      const nodes = new Map(), candidates = [];
      const deadline = () => {
        if (Date.now() - started > MAX_MS) {
          metrics.durationMs = Date.now() - started;
          fail('Read deadline exceeded; no partial graph');
        }
      };
      phase = 'province-enumeration';
      for (let i = 0; i < count; ++i) {
        const province = first.add(i * 0x2e10), id = province.add(0x20).readS32();
        // Native strait functions index world+1CA8 by ID. Prove that relation.
        if (id !== i || id < 0 || id > MAX_ID || nodes.has(id)) fail('Province ID/index invariant');
        const geometry = province.add(0x28).readPointer();
        readable(geometry, 0x230);
        if (geometry.add(0x150).readS32() !== id) fail('Geometry ID mismatch');
        const flags = geometry.add(0x228).readU8();
        const land = (flags & 8) !== 0, lake = (flags & 0x10) !== 0;
        const impassable = (geometry.add(0x229).readU8() & 8) !== 0;
        const adjacent = geometry.add(0x168).readPointer(), adjacentEnd = geometry.add(0x170).readPointer();
        const degree = countSpan(adjacent, adjacentEnd, 0x24, count, 'Adjacency vector');
        metrics.adjacencyCount += degree;
        if (metrics.adjacencyCount > MAX_EDGES) fail('Too many adjacency entries');
        const record = { id, province, geometry, land, lake, impassable, adjacent, adjacentEnd, degree, allowed: false };
        nodes.set(id, record);
        if (id > 0 && land && !lake && !impassable) { candidates.push(record); ++metrics.landCount; }
        if ((i & 255) === 0) deadline();
      }
      const source = nodes.get(origin);
      if (!source || !source.province.equals(originPointer) || !candidates.includes(source)) fail('Invalid land origin');
      // Validate every edge before any engine query. Do not silently accept corrupt/unknown records.
      phase = 'adjacency-validation';
      for (const node of nodes.values()) {
        for (let j = 0; j < node.degree; ++j) {
          const edge = node.adjacent.add(j * 0x24), to = edge.readS32();
          const from = edge.add(4).readS32(), through = edge.add(8).readS32(), type = edge.add(0x1c).readS32();
          if (from !== node.id || !nodes.has(to) || to === node.id || type < 0 || type > 4)
            fail('Invalid adjacency record ' + JSON.stringify({ source: node.id, from, to, type, through }));
        }
        deadline();
      }
      // Any legal/access-filtered path of at most R hops is also a path in this
      // more permissive topology. Thus only nodes in its R-hop ball can affect
      // scope membership. Keep every province/adjacency validated above; this
      // limits costly access calls, never the independent native movement map.
      let relevant = null, queryScope = null;
      if (scoped) {
        phase = 'scope-topology';
        const center = nodes.get(input.center);
        if (!center || !center.land || center.lake || center.impassable) fail('Scope center is not admissible land');
        const distance = new Map([[input.center, 0]]), queue = [input.center];
        for (let i = 0; i < queue.length; i++) {
          const node = nodes.get(queue[i]), depth = distance.get(node.id);
          if (depth >= input.radius) continue;
          for (let j = 0; j < node.degree; j++) {
            const edge = node.adjacent.add(j * 0x24), type = edge.add(0x1c).readS32();
            if (type !== 0 && type !== 1 && type !== 2) continue;
            const next = nodes.get(edge.readS32());
            if (!next || next.id <= 0 || !next.land || next.lake || next.impassable || distance.has(next.id)) continue;
            distance.set(next.id, depth + 1); queue.push(next.id);
          }
          deadline();
        }
        relevant = new Set(distance.keys());
        queryScope = { center: input.center, radius: input.radius, topologySupersetSize: relevant.size,
          originIncludedSeparately: !relevant.has(origin) };
        relevant.add(origin); // Preserve the independent current-origin access proof.
      }
      phase = 'military-tag';
      const outTag = Memory.alloc(8);
      const returnedTag = getMilitaryTag(army, outTag); ++metrics.nativeTagCalls;
      const military = ownedTagAt(outTag);
      diagnostic = { army: army.toString(), outTag: outTag.toString(), returnedTag: returnedTag.toString(),
        // This is our live Memory.alloc(8), not an unvalidated game pointer.
        militaryTagRaw: '0x' + military.value.toString(16), militaryIndex: military.index,
        countries: initial.countries.toString() };
      if (!returnedTag.equals(outTag)) fail('Military tag getter ABI mismatch');
      phase = 'military-tag-buffer';
      if (!military.valid || military.kind === 7 || military.index <= 0) fail('Invalid military tag');
      phase = 'military-country-slot';
      const militarySlot = initial.countries.add(military.index * 8);
      diagnostic.militarySlot = militarySlot.toString();
      readable(militarySlot, 8);
      const militaryCountry = militarySlot.readPointer(); diagnostic.militaryCountry = militaryCountry.toString();
      phase = 'military-country-object';
      readable(militaryCountry, 0x28);
      if (militaryCountry.add(0x20).readU64().compare(military.value) !== 0) fail('Military country/tag mismatch');
      diagnostic = null;
      const provinces = [], range_edges = [], edgeKeys = new Set();
      phase = 'native-access';
      for (const node of candidates) {
        if (!relevant || relevant.has(node.id)) {
          node.allowed = haveAccess(army, node.province, 0, 0, 0, uint64('0x2d2d2d'), NULL, 0, NULL) !== 0;
          ++metrics.nativeAccessCalls;
        }
        if (node.allowed) ++metrics.accessAllowedCount;
        const provinceOwner = tagAt(node.province.add(0x468));
        provinces.push({ id: node.id, owned_by_player: provinceOwner.valid && provinceOwner.value.compare(initial.player.value) === 0,
          occupied_by_hostile: false });
        deadline();
      }
      if (!source.allowed) fail('Army origin has no native access');
      phase = 'range-edges';
      for (const node of candidates) {
        if (!node.allowed) continue;
        for (let j = 0; j < node.degree; ++j) {
          const edge = node.adjacent.add(j * 0x24), type = edge.add(0x1c).readS32();
          if (type !== 0 && type !== 1 && type !== 2) continue;
          const target = nodes.get(edge.readS32());
          if (!target || !target.allowed) continue;
          if (type === 1) {
            // Type 1 also appears on sea/coast adjacency. Only a land-to-land
            // edge retained by this graph is considered a strait here. Native
            // 0x96F691..697 explicitly accepts Through=0 as "not blocked".
            const through = edge.add(8).readS32(), sea = nodes.get(through);
            if (through !== 0 && (!sea || through < 0 || sea.land || sea.lake)) {
              fail('Invalid strait through province ' + JSON.stringify({
                from: node.id, to: target.id, type, through,
                sea: sea ? { id: sea.id, land: sea.land, lake: sea.lake } : null
              }));
            }
            const blocked = isStraitBlocked(military.value, edge) !== 0; ++metrics.nativeStraitCalls;
            if (blocked) continue;
          }
          const key = node.id + ':' + target.id;
          if (!edgeKeys.has(key)) { edgeKeys.add(key); range_edges.push([node.id, target.id]); }
        }
        deadline();
      }
      phase = 'final-validation';
      const final = active();
      if (!final.world.equals(initial.world) || final.player.value.compare(initial.player.value) !== 0 || final.day !== initial.day ||
          !at(0x233fed8).readPointer().equals(map) || !map.add(0x6f0).readPointer().equals(first) ||
          !map.add(0x6f8).readPointer().equals(end) || army.add(0x20).readU64().compare(armyId) !== 0 ||
          !army.readPointer().equals(vtable) || !army.add(0xe8).readPointer().equals(originPointer) ||
          army.add(0xd0).readU64().compare(owner.value) !== 0) fail('World/army changed during snapshot');
      if (input.panel && !input.panel.add(0x40).readPointer().equals(army)) fail('Panel selection changed');
      const finalTag = Memory.alloc(8);
      if (!getMilitaryTag(army, finalTag).equals(finalTag) || ownedTagAt(finalTag).value.compare(military.value) !== 0)
        fail('Military tag changed during snapshot');
      ++metrics.nativeTagCalls;
      for (const node of nodes.values()) {
        if (!node.geometry.add(0x168).readPointer().equals(node.adjacent) ||
            !node.geometry.add(0x170).readPointer().equals(node.adjacentEnd)) fail('Adjacency storage changed');
      }
      if (initial.world.add(0x1e10).readU8() !== 0) fail('Daily update began during snapshot');
      deadline();
      metrics.edgeCount = range_edges.length; metrics.durationMs = Date.now() - started;
      last = { ok: true, metrics }; ++reads;
      return { armyId: '0x' + armyId.toString(16), origin, day: initial.day, world: initial.world.toString(),
        player: '0x' + initial.player.value.toString(16), militaryTag: '0x' + military.value.toString(16),
        provinces, range_edges, count: metrics, geography_complete: true, targets_complete: false,
        orders_permitted: false, evidence: { purpose: 'range-preview-only', distance: 'geographical-equal-hops',
          forts_affect_range: false, access: 'native-army-vslot-0x120', straits: 'native-0x96f650',
          query_scope: queryScope, movement_map_truncated: false,
          hostile_occupation: 'not-read-placeholder-false', enemies: 'not-read', routes: 'not-read',
          ui_thread: input.uiThreadId, native_queries_may_update_diagnostics: true } };
    } catch (e) {
      metrics.durationMs = Date.now() - started;
      const contextualError = Error(String(e) + '; phase=' + phase + '; metrics=' + JSON.stringify(metrics) +
        (diagnostic ? '; diagnostic=' + JSON.stringify(diagnostic) : ''));
      last = { ok: false, phase, error: String(contextualError), metrics }; throw contextualError;
    } finally { busy = false; readableRegions = []; recentRegion = null; currentMetrics = null; }
  }
  return Object.freeze({ read, status: () => ({ busy, reads, last }) });
}
