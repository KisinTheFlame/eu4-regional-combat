'use strict';
// Synthetic memory and native call mocks only: no Frida attach or game.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_routes_module.js'), 'utf8');
function fixture(mode = 'normal', sharedMemoryHelper = false) {
  const memory = new Map();
  const state = { mode, calls: 0, freed: [], outputs: [], ownHeaders: [], rangeReads: [], rangeRecords: [], tid: 7, serial: 0x500000000n };
  const value = x => x instanceof U64 ? x.n : BigInt(x);
  class U64 {
    constructor(n) { this.n = value(n); }
    compare(x) { const y = value(x); return this.n < y ? -1 : this.n > y ? 1 : 0; }
    toString(radix = 10) { return this.n.toString(radix); }
    equals(x) { return this.compare(x) === 0; }
  }
  class Pointer extends U64 {
    add(x) { return new Pointer(this.n + value(x)); }
    sub(x) { return new Pointer(this.n - value(x)); }
    isNull() { return this.n === 0n; }
    toString() { return '0x' + this.n.toString(16); }
    read(size) { let n = 0n; for (let i = 0; i < size; i++) n |= BigInt(memory.get(this.n + BigInt(i)) || 0) << BigInt(i * 8); return n; }
    write(n, size) { n = BigInt.asUintN(size * 8, value(n)); for (let i = 0; i < size; i++) memory.set(this.n + BigInt(i), Number((n >> BigInt(i * 8)) & 255n)); }
    readPointer() { return new Pointer(this.read(8)); }
    readU64() { return new U64(this.read(8)); }
    readS32() { return Number(BigInt.asIntN(32, this.read(4))); }
    readS16() { return Number(BigInt.asIntN(16, this.read(2))); }
    readU8() { return Number(this.read(1)); }
    readByteArray(size) { return Uint8Array.from(Array.from({ length: size }, (_, i) => this.add(i).readU8())).buffer; }
    writePointer(n) { this.write(n, 8); }
    writeU64(n) { this.write(n, 8); }
    writeS32(n) { this.write(n, 4); }
    writeU8(n) { this.write(n, 1); }
    writeByteArray(a) { a.forEach((x, i) => this.add(i).writeU8(x)); }
  }
  const ptr = n => new Pointer(n), uint64 = n => new U64(n);
  const base = ptr(0x140000000n), world = ptr(0x200000000n), map = ptr(0x210000000n);
  const first = ptr(0x220000000n), army = ptr(0x230000000n);
  const Memory = { alloc(size) { const p = ptr(state.serial); state.serial += BigInt(size + 0x100); if (size === 0x18) state.ownHeaders.push(p); return p; } };
  function list(where, ids, output = true) {
    const nodes = ids.map(() => Memory.alloc(0x20));
    where.writeByteArray(new Array(0x18).fill(0));
    nodes.forEach((n, i) => { n.writeS32(ids[i]); n.add(8).writePointer(i ? nodes[i - 1] : 0); n.add(0x10).writePointer(i + 1 < nodes.length ? nodes[i + 1] : 0); });
    where.writePointer(nodes.length ? nodes[0] : 0); where.add(8).writePointer(nodes.length ? nodes.at(-1) : 0); where.add(0x10).writeS32(nodes.length);
    if (output) state.outputs.push(...nodes.map(p => p.toString()));
    return nodes;
  }
  for (const [r, text] of [[0x96c520, '4c 89 4c 24 20 48 89 54 24 10 48 89 4c 24 08 55'], [0x17394f0, 'e9 2b 45 02 00 cc cc cc cc cc cc cc cc cc cc cc']])
    base.add(r).writeByteArray(text.split(' ').map(x => parseInt(x, 16)));
  base.add(0x233fe78).writePointer(world); base.add(0x233fed8).writePointer(map);
  world.add(0x1ca8).writePointer(first); world.add(0x1dd0).writeS32(56678904);
  const tag = 0x010000b900534143n;
  world.add(0x1e60).writeU64(tag); army.add(0xd0).writeU64(tag);
  const provinceCount = mode === 'manySeaRoutes' ? 25 : 5;
  map.add(0x6f0).writePointer(first); map.add(0x6f8).writePointer(first.add(provinceCount * 0x2e10));
  for (let id = 0; id < provinceCount; id++) {
    const p = first.add(id * 0x2e10), geo = ptr(0x240000000n).add(id * 0x1000);
    p.add(0x20).writeS32(id); p.add(0x28).writePointer(geo); geo.add(0x228).writeU8(8);
  }
  army.writePointer(base.add(0x1c42540)); army.add(0x20).writeU64('0xfedcba9800000036');
  army.add(0xe8).writePointer(first.add(0x2e10)); list(army.add(0x100), [], false);
  const original = mode === 'ownership' || mode === 'pathChanged' ? list(army.add(0x100), [2], false) : [];
  const Process = { arch: 'x64', getCurrentThreadId: () => state.tid,
    findRangeByAddress: p => {
      state.rangeReads.push(p.toString());
      if (p.isNull() || state.denyMemory) return null;
      // A real OS range cannot simultaneously span a cloaked/unreadable hole.
      // Clip the mock's readable ranges around hidden spans so cache coverage
      // is tested against coherent memory maps, including new query allocations.
      const hidden = mode === 'cloakedHeader' ? state.ownHeaders.map(h => [h, h.add(0x18)]) :
        mode === 'cloakedGameHeader' ? [[army.add(0x100), army.add(0x118)]] :
        mode === 'cloakedGameNode' ? state.outputs.map(x => [ptr(x), ptr(x).add(0x20)]) : [];
      let base = ptr(0x100000000n), end = ptr(0x1100000000n);
      for (const [start, stop] of hidden) {
        if (p.compare(start) >= 0 && p.compare(stop) < 0) return null;
        if (stop.compare(p) <= 0 && stop.compare(base) > 0) base = stop;
        if (start.compare(p) > 0 && start.compare(end) < 0) end = start;
      }
      if (state.fragmentSize) {
        const fragmentBase = ptr(p.n / BigInt(state.fragmentSize) * BigInt(state.fragmentSize));
        const fragmentEnd = fragmentBase.add(state.fragmentSize);
        if (fragmentBase.compare(base) > 0) base = fragmentBase;
        if (fragmentEnd.compare(end) < 0) end = fragmentEnd;
      }
      state.rangeRecords.push([base.toString(), end.toString()]);
      return { base, size: Number(end.sub(base).toString()), protection: 'rw-' };
    } };
  function NativeFunction(p, result, args, options) {
    assert.equal(options.abi, 'win64'); assert.equal(options.scheduling, 'exclusive');
    if (p.equals(base.add(0x17394f0))) return (node, size) => { assert.equal(size, 0x20); state.freed.push(node.toString()); };
    assert(p.equals(base.add(0x96c520)));
    return (policy, u, origin, goal, output, opts, arg7, visited) => {
      state.calls++; assert(u.equals(army)); assert(origin.equals(first.add(0x2e10)));
      assert(policy.readPointer().equals(base.add(0x1c3af98))); assert.equal(opts.add(8).readU8(), 1);
      assert.equal(opts.add(9).readU8(), 0, 'current-origin replacement must not use append-tail history');
      for (const offset of [0, 1, 2, 3, 4, 5, 6, 7, 0x40]) assert.equal(opts.add(offset).readU8(), 0, 'no passage bypass or alternate output encoding');
      assert.equal(opts.add(12).readS32(), -1); assert.equal(arg7, 0); assert(visited.isNull());
      const id = goal.add(0x20).readS32();
      if (state.mode === 'ownership') {
        output.writePointer(original[0]); output.add(8).writePointer(original[0]); output.add(0x10).writeS32(1); return 1;
      }
      list(output, id === 1 ? [] : state.mode === 'wrongEndpoint' ? [4] : state.mode === 'unknownNode' ? [99, id] :
        state.mode === 'seaThenUnknown' ? [2, 99, id] : [2, id]);
      if (['seaRoute', 'seaThenUnknown', 'seaBadTail', 'manySeaRoutes'].includes(state.mode)) {
        const geo = first.add(2 * 0x2e10).add(0x28).readPointer();
        geo.add(0x228).writeU8(0x80); geo.add(0x229).writeU8(2);
      }
      if (state.mode === 'straitLand') {
        // A through sea is metadata of a land-to-land adjacency, not a path
        // node. The returned path remains [2,3]; do not reject by map sea count.
        first.add(4 * 0x2e10).add(0x28).readPointer().add(0x228).writeU8(0x80);
      }
      if (state.mode === 'newBorrowedPath') {
        const n = list(army.add(0x100), [2, id], false);
        // Discard/free the mock's earlier allocation so the simulated native output
        // now aliases its newly mutated army path, not the original path.
        for (const p of state.outputs.splice(0)) state.freed.push(p);
        output.writePointer(n[0]); output.add(8).writePointer(n.at(-1));
        state.newArmyNodes = n.map(p => p.toString());
      }
      if (state.mode === 'contextChanged') world.add(0x1dd0).writeS32(56678928);
      if (state.mode === 'pathChanged') list(army.add(0x100), [2], false);
      if (state.mode === 'worldChanged') base.add(0x233fe78).writePointer(ptr(0x250000000n));
      if (state.mode === 'nativeThrows') throw Error('mock native failure after allocating output');
      if (state.mode === 'badTail' || state.mode === 'seaBadTail') output.add(8).writePointer(0);
      return state.mode === 'noRoute' ? 0 : 1;
    };
  }
  const sandbox = { Process, Memory, NativeFunction, ptr, uint64, Date, Uint8Array };
  if (sharedMemoryHelper) {
    const memoryQuery = Process.findRangeByAddress;
    sandbox.createNativeMemoryQuery = () => address => state.helperReject ? null : memoryQuery(address);
    Process.findRangeByAddress = () => assert.fail('Installed helper must not fall back to Process.findRangeByAddress');
  }
  vm.createContext(sandbox); vm.runInContext(source, sandbox);
  const reader = sandbox.createNativeRoutesModule({ base, path: 'C:/work/game-stage/eu4.exe' });
  const input = { army, armyId: '0xfedcba9800000036', world, uiThreadId: 7, goals: [3] };
  return { reader, input, state, army, world, original, list };
}
let checks = 0;
function test(name, f) { f(); checks++; process.stdout.write('ok ' + name + '\n'); }
const allFreed = f => assert.deepEqual([...f.state.freed].sort(), [...f.state.outputs].sort());
test('weighted-route hops and explicit unbound/incomplete DTO', () => {
  const f = fixture(), r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, true); assert.equal(r.exact_routes.complete, false);
  assert.equal(r.exact_routes.steps['3'], 2); assert.equal(r.exact_routes.steps['1'], 0);
  assert.equal(r.armyId, '18364758542507835446'); assert.match(r.evidence.distance, /not shortest-hop/);
  assert.equal(r.orders_permitted, false); allFreed(f);
});
test('no route is explicit, absent steps, allocated output still freed', () => {
  const f = fixture('noRoute'), r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, true); assert.equal(r.unreachable[0], 3);
  assert.equal(r.exact_routes.steps['3'], undefined); assert.equal(r.results[0].steps, null); allFreed(f);
});
test('non-land selected route rejects only that candidate, preserving bounded diagnostic and cleanup', () => {
  const f = fixture('seaRoute'); f.input.goals = [3, 1]; const r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, true); assert.equal(r.poisoned, undefined); assert.equal(f.reader.status().poisoned, false);
  assert.equal(r.exact_routes.steps['3'], undefined); assert.equal(r.exact_routes.steps['1'], 0);
  assert.deepEqual(Array.from(r.unreachable), [3]); assert.equal(r.results[0].reason, 'chosen_route_non_land');
  assert.equal(r.results[0].native_reachable, true); assert.equal(r.results[0].steps, null);
  const d = r.rejections[0]; assert.equal(d.goal, 3); assert.equal(d.origin, 1); assert.equal(d.offending_province, 2);
  assert.equal(d.path_index, 0); assert.equal(d.previous, 1); assert.equal(d.next, 3); assert.equal(d.path_length, 2);
  assert.equal(d.flags228, 0x80); assert.equal(d.flags229, 2); assert.equal(d.options_09, 0);
  assert.equal(d.cleanup_confirmed, true); assert.equal(d.native_success, true); assert.equal(r.rejection_count, 1); allFreed(f);
});
test('land endpoints across a strait remain accepted when through sea is not a route node', () => {
  const f = fixture('straitLand'), r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, true); assert.equal(r.exact_routes.steps['3'], 2); assert.equal(r.rejections.length, 0); allFreed(f);
});
test('route diagnostics are capped without losing complete candidate classification', () => {
  const f = fixture('manySeaRoutes'); f.input.goals = Array.from({ length: 20 }, (_, i) => i + 3);
  const r = f.reader.readRoutes(f.input); assert.equal(r.routes_complete, true);
  assert.equal(r.rejections.length, 8); assert.equal(r.rejection_count, 20); assert.equal(r.unreachable.length, 20);
  assert.equal(r.results.length, 20); allFreed(f);
});
for (const mode of ['unknownNode', 'seaThenUnknown']) test(mode + ' remains a whole-batch failure, not a conservative candidate skip', () => {
  const f = fixture(mode), r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, false); assert.match(r.reason, /Unknown route province/);
  assert.equal(r.query_diagnostic.goal, 3); assert.equal(r.query_diagnostic.offending_province, 99);
  assert.equal(r.query_diagnostic.cleanup_confirmed, true); assert.equal(r.poisoned, false); allFreed(f);
});
test('sea route with broken native ownership remains quarantined', () => {
  const f = fixture('seaBadTail'), r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, false); assert.equal(r.poisoned, true); assert.equal(f.state.freed.length, 0);
  assert.equal(r.query_diagnostic.cleanup_confirmed, false);
});
for (const mode of ['wrongEndpoint', 'contextChanged', 'pathChanged', 'worldChanged', 'nativeThrows'])
  test(mode + ' fails closed and frees query-owned output', () => {
    const f = fixture(mode), r = f.reader.readRoutes(f.input);
    assert.equal(r.routes_complete, false); assert.equal(r.exact_routes, null); allFreed(f);
    assert.equal(f.reader.status().poisoned, false);
  });
test('borrowed original army path is NEVER freed, reader quarantines', () => {
  const f = fixture('ownership'), r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, false); assert.equal(f.state.freed.length, 0);
  assert.equal(f.reader.status().poisoned, true); assert.equal(f.army.add(0x100).readPointer().toString(), f.original[0].toString());
  f.reader.readRoutes(f.input); assert.equal(f.state.calls, 1);
});
test('newly borrowed army path is protected during cleanup', () => {
  const f = fixture('newBorrowedPath'), r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, false); assert.equal(r.poisoned, true);
  for (const p of f.state.newArmyNodes) assert.equal(f.state.freed.includes(p), false);
});
test('bad native tail quarantines without unsafe free', () => {
  const f = fixture('badTail'), r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, false); assert.equal(r.poisoned, true); assert.equal(f.state.freed.length, 0);
});
test('wrong UI thread and wrong expected army fail before native calls', () => {
  const f = fixture(); f.state.tid = 8; assert.equal(f.reader.readRoutes(f.input).routes_complete, false);
  f.state.tid = 7; f.input.armyId = '54'; assert.equal(f.reader.readRoutes(f.input).routes_complete, false); assert.equal(f.state.calls, 0);
});
test('bounds, unknown target, exact ID representation reject before query', () => {
  const f = fixture();
  for (const goals of [Array(257).fill(3), [-1], [3.5], [99]]) {
    f.input.goals = goals; assert.equal(f.reader.readRoutes(f.input).routes_complete, false);
  }
  f.input.goals = [3];
  for (const id of ['18446744073709551616', '0x10000000000000000']) { f.input.armyId = id; assert.equal(f.reader.readRoutes(f.input).routes_complete, false); }
  f.input.armyId = 123; assert.equal(f.reader.readRoutes(f.input).routes_complete, false); assert.equal(f.state.calls, 0);
});
test('origin query and duplicate goals do not invent hops', () => {
  const f = fixture(); f.input.goals = [1, 1, 3]; const r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, true); assert.equal(f.state.calls, 2); assert.equal(r.exact_routes.steps['1'], 0); allFreed(f);
});
for (const goal of [1, 3]) test('cloaked owned header works for goal ' + goal + ' and cleanup', () => {
  const f = fixture('cloakedHeader'); f.input.goals = [goal]; const r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, true); assert.equal(f.reader.status().poisoned, false); allFreed(f);
  for (const h of f.state.ownHeaders) assert.equal(f.state.rangeReads.includes(h.toString()), false);
  for (const n of f.state.outputs) assert(f.state.rangeRecords.some(([start, end]) => BigInt(n) >= BigInt(start) && BigInt(n) + 0x20n <= BigInt(end)), 'game-owned nodes require a proven readable range, possibly cached');
});
test('cloaked game army header is not granted an owned-buffer bypass', () => {
  const f = fixture('cloakedGameHeader'), r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, false); assert.equal(f.state.calls, 0); assert.match(r.reason, /Unreadable/);
});
test('cloaked game output node is rejected and cleanup reported unsafe', () => {
  const f = fixture('cloakedGameNode'), r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, false); assert.equal(r.poisoned, true); assert.equal(f.state.freed.length, 0);
  assert.match(r.reason, /Unsafe output cleanup.*Unreadable/);
});
test('private synchronous route consumer keeps temporary path until complete callback', () => {
  const f = fixture(); let called = false;
  const r = f.reader.withRoute(f.input, route => {
    called = true; assert.equal(f.state.freed.length, 0); assert.deepEqual(Array.from(route.ids), [2, 3]);
    assert.equal(route.origin, 1); assert.equal(route.destination, 3);
    const installed = f.list(f.army.add(0x100), [2, 3], false);
    f.state.installed = installed.map(p => p.toString()); return { accepted: true };
  });
  assert(called); assert.equal(r.routes_complete, true); assert.equal(r.consumed, true); assert.equal(r.result.accepted, true);
  assert.equal(r.query_diagnostic.cleanup_confirmed, true); allFreed(f);
  for (const p of f.state.installed) assert(!f.state.freed.includes(p));
});
test('private consumer refusal frees only query-owned nodes', () => {
  const f = fixture(), r = f.reader.withRoute(f.input, () => { throw Error('Authorization revoked'); });
  assert.equal(r.routes_complete, false); assert.match(r.reason, /Authorization revoked/); assert.equal(r.poisoned, false); allFreed(f);
});
test('nonland and rejected routes never invoke private consumer', () => {
  for (const mode of ['seaRoute', 'noRoute']) { const f = fixture(mode); const r = f.reader.withRoute(f.input, () => assert.fail('Forbidden callback'));
    assert.equal(r.routes_complete, true); assert.notEqual(r.consumed, true); allFreed(f); }
});
test('consumer changing installed path to borrow input is quarantined without freeing it', () => {
  const f = fixture(), r = f.reader.withRoute(f.input, route => {
    f.army.add(0x100).writePointer(route.list.readPointer()); f.army.add(0x108).writePointer(route.list.add(8).readPointer());
    f.army.add(0x110).writeS32(route.ids.length); return true;
  });
  assert.equal(r.routes_complete, false); assert.equal(r.poisoned, true); assert.equal(f.state.freed.length, 0);
});
test('private consumer forbids multigoal and asynchronous results', () => {
  const f = fixture(); f.input.goals = [1, 3]; assert.equal(f.reader.withRoute(f.input, () => true).routes_complete, false); assert.equal(f.state.calls, 0);
  f.input.goals = [3]; const r = f.reader.withRoute(f.input, () => ({ then() {} })); assert.equal(r.routes_complete, false); assert.match(r.reason, /Asynchronous/); allFreed(f);
});
test('readable spans are reused within an operation and empty after success', () => {
  const f = fixture(), r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, true); assert(r.read_metrics.cacheHits > 0);
  assert(r.read_metrics.rangeQueries < r.read_metrics.spanChecks); assert.equal(f.reader.status().cachedReadableSpans, 0);
});
test('no readable span survives into a later successful or failing operation', () => {
  const f = fixture(), first = f.reader.readRoutes(f.input); assert.equal(first.routes_complete, true);
  const count = f.state.rangeReads.length, second = f.reader.readRoutes(f.input);
  assert.equal(second.routes_complete, true); assert(second.read_metrics.rangeQueries > 0); assert(f.state.rangeReads.length > count);
  f.state.denyMemory = true; const third = f.reader.readRoutes(f.input);
  assert.equal(third.routes_complete, false); assert.equal(third.read_metrics.rangeQueries, 1);
  assert.equal(third.read_metrics.cacheHits, 0); assert.equal(f.reader.status().cachedReadableSpans, 0);
});
test('cache bounds hold across many small readable regions', () => {
  const f = fixture(); f.state.fragmentSize = 0x100; const r = f.reader.readRoutes(f.input);
  assert.equal(r.routes_complete, true); assert.equal(r.read_metrics.peakCachedSpans, f.reader.status().maxReadableSpans);
  assert(r.read_metrics.rangeQueries > 256); assert.equal(f.reader.status().cachedReadableSpans, 0);
});
test('consumer native mutation invalidates cached spans before cleanup', () => {
  const f = fixture(), r = f.reader.withRoute(f.input, () => { f.state.denyMemory = true; return true; });
  assert.equal(r.routes_complete, false); assert.equal(r.poisoned, true); assert.equal(f.state.freed.length, 0);
  assert.equal(f.reader.status().cachedReadableSpans, 0);
});
test('failed and reentrant route reads do not retain or corrupt outer cache', () => {
  const f = fixture(); const r = f.reader.withRoute(f.input, () => {
    const nested = f.reader.readRoutes(f.input); assert.equal(nested.routes_complete, false); assert.match(nested.reason, /Reentrant/); return true;
  });
  assert.equal(r.routes_complete, true); assert.equal(f.reader.status().cachedReadableSpans, 0); allFreed(f);
  const bad = fixture('badTail'); assert.equal(bad.reader.readRoutes(bad.input).routes_complete, false); assert.equal(bad.reader.status().cachedReadableSpans, 0);
});
test('shared memory helper is preferred and a failed helper query never falls back', () => {
  const f = fixture('normal', true); assert.equal(f.reader.readRoutes(f.input).routes_complete, true);
  f.state.helperReject = true; const r = f.reader.readRoutes(f.input); assert.equal(r.routes_complete, false); assert.match(r.reason, /Unreadable/);
});
process.stdout.write(`${checks} native route tests passed\n`);
