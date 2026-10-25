'use strict';
// Synthetic memory/native-call contract tests; these do not attach to EU4.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_geography.js'), 'utf8');

function fixture() {
  const fields = new Map(), prefixes = new Map();
  const state = { denied: new Set(), blocked: false, calls: [], queries: 0, now: 0, late: false, changed: false };
  function value(x) { return x instanceof Pointer || x instanceof U64 ? x.n : BigInt(x); }
  class U64 {
    constructor(x) { this.n = value(x); }
    toString(radix = 10) { return this.n.toString(radix); }
    compare(other) { const y = value(other); return this.n < y ? -1 : this.n > y ? 1 : 0; }
  }
  class Pointer extends U64 {
    add(x) { return new Pointer(this.n + value(x)); }
    sub(x) { return new Pointer(this.n - value(x)); }
    equals(other) { return this.compare(other) === 0; }
    isNull() { return this.n === 0n; }
    toString() { return '0x' + this.n.toString(16); }
    readPointer() { return new Pointer(fields.get(this.n) ?? 0n); }
    readU64() { return new U64(fields.get(this.n) ?? 0n); }
    readS32() { return Number(fields.get(this.n) ?? 0n); }
    readS16() { return this.readS32(); }
    readU8() { return this.readS32(); }
    readByteArray(size) { return Uint8Array.from(prefixes.get(this.n) ?? new Array(size).fill(0)).buffer; }
  }
  const ptr = x => new Pointer(x), set = (p, x) => fields.set(value(p), value(x));
  const base = ptr(0x140000000n), world = ptr(0x200000000n), map = ptr(0x210000000n);
  const manager = ptr(0x220000000n), countries = ptr(0x221000000n), army = ptr(0x230000000n);
  const first = ptr(0x240000000n), panel = ptr(0x250000000n);
  const player = 0x0100000100534143n, military = 0x0100000200465241n;
  const tag = (p, x, index) => { set(p, x); set(p.add(4), index); set(p.add(6), 0); set(p.add(7), 1); };
  for (const [rva, hex] of [
    [0x1a2280, '48 89 5c 24 08 48 89 6c 24 10 56 57 41 56 48 83'],
    [0x1a8d20, '48 89 5c 24 08 57 48 83 ec 20 48 8b da 48 8b f9'],
    [0x96f650, '48 89 5c 24 10 48 89 6c 24 18 48 89 74 24 20 48']
  ]) prefixes.set(base.add(rva).n, hex.split(' ').map(x => parseInt(x, 16)));
  set(base.add(0x233fe78), world); set(base.add(0x233fed8), map); set(base.add(0x233d8d0), manager);
  set(manager.add(0x118), countries); tag(world.add(0x1e60), player, 1); set(world.add(0x1dd0), 123);
  for (const [index, t] of [[1, player], [2, military]]) {
    const c = ptr(0x222000000n + BigInt(index) * 0x1000n);
    set(countries.add(index * 8), c); tag(c.add(0x20), t, index);
  }
  set(map.add(0x6f0), first); set(map.add(0x6f8), first.add(6 * 0x2e10)); set(world.add(0x1ca8), first);
  set(army, base.add(0x1c42540)); set(base.add(0x1c42540 + 0x120), base.add(0x1a2280));
  set(base.add(0x1c42540 + 0x138), base.add(0x1a8d20));
  set(army.add(0x20), 0x19d300000036n); tag(army.add(0xd0), player, 1);
  set(army.add(0xe8), first.add(0x2e10)); set(panel.add(0x40), army);
  const geometries = [], edges = [];
  for (let id = 0; id < 6; ++id) {
    const p = first.add(id * 0x2e10), g = ptr(0x260000000n + BigInt(id) * 0x1000n);
    set(p.add(0x20), id); set(p.add(0x28), g); set(g.add(0x150), id);
    set(g.add(0x228), id > 0 && id !== 4 ? 8 : 0); set(g.add(0x229), id === 5 ? 8 : 0);
    tag(p.add(0x468), id === 3 ? military : player, id === 3 ? 2 : 1);
    const a = ptr(0x270000000n + BigInt(id) * 0x1000n);
    const data = id === 1 ? [[2, 0, 0], [3, 1, 4], [5, 0, 0]] :
      id === 2 ? [[1, 2, 0], [3, 3, 0], [3, 4, 0]] : id === 3 ? [[1, 1, 4]] : [];
    set(g.add(0x168), a); set(g.add(0x170), a.add(data.length * 0x24));
    data.forEach(([to, type, through], i) => {
      const e = a.add(i * 0x24); set(e, to); set(e.add(4), id); set(e.add(8), through); set(e.add(0x1c), type); edges.push(e);
    });
    geometries.push(g);
  }
  let alloc = ptr(0x280000000n);
  const context = vm.createContext({
    ptr, uint64: x => new U64(x), Uint8Array, Date: { now: () => state.now },
    Process: { arch: 'x64', getCurrentThreadId: () => 7, findRangeByAddress(p) {
      ++state.queries;
      const b = p.n & ~0xfffffn;
      if (state.unreadable === b) return null;
      return { base: ptr(b), size: 0x100000, protection: 'rw-' };
    } },
    Memory: { alloc(size) { const p = alloc; alloc = alloc.add(size + 16); return p; } },
    NativeFunction: function(address) {
      const rva = Number(address.n - base.n);
      if (rva === 0x1a8d20) return (_army, out) => { tag(out, military, 2); return out; };
      if (rva === 0x1a2280) return (...args) => {
        assert.equal(args.length, 9); assert.equal(args[5].toString(16), '2d2d2d');
        const id = args[1].add(0x20).readS32(); state.calls.push(['access', id]);
        if (state.late) state.now = 6000;
        if (state.changed) set(world.add(0x1dd0), 124);
        if (state.dailyDuringRead) set(world.add(0x1e10), 1);
        return state.denied.has(id) ? 0 : 1;
      };
      if (rva === 0x96f650) return (t, edge) => {
        assert.equal(t.n, military, 'straits use effective military Tag, not owner Tag');
        state.calls.push(['strait', edge.toString()]); return state.blocked ? 1 : 0;
      };
      throw Error('Unexpected native function');
    }
  });
  vm.runInContext(source, context);
  const reader = context.createGeographyReader(base);
  return { state, reader, run: () => reader.read({ panel, uiThreadId: 7 }), set, geometries, edges, panel, world };
}

{
  const f = fixture(), graph = f.run();
  assert.deepEqual(JSON.parse(JSON.stringify(graph.range_edges)), [[1, 2], [1, 3], [2, 1], [3, 1]]);
  assert.deepEqual(JSON.parse(JSON.stringify(graph.provinces)), [
    { id: 1, owned_by_player: true, occupied_by_hostile: false },
    { id: 2, owned_by_player: true, occupied_by_hostile: false },
    { id: 3, owned_by_player: false, occupied_by_hostile: false }
  ]);
  assert.equal(graph.orders_permitted, false); assert.equal(graph.targets_complete, false);
  assert.equal(graph.armyId, '0x19d300000036'); assert.equal(graph.count.nativeAccessCalls, 3);
  assert.ok(graph.count.regionQueries < graph.count.readableCalls);
  const before = f.state.queries; f.run();
  assert.ok(f.state.queries > before, 'region cache must not survive a read');
}
{
  const f = fixture(); f.state.blocked = true;
  assert.deepEqual(JSON.parse(JSON.stringify(f.run().range_edges)), [[1, 2], [2, 1]]);
}
{
  const f = fixture(); f.state.denied.add(2);
  assert.deepEqual(JSON.parse(JSON.stringify(f.run().range_edges)), [[1, 3], [3, 1]]);
}
{
  const f = fixture(); f.set(f.edges[0].add(0x1c), 99);
  assert.throws(f.run, /Invalid adjacency record/); assert.equal(f.state.calls.length, 0);
}
{
  const f = fixture(); f.set(f.geometries[1].add(0x170), 0);
  assert.throws(f.run, /Adjacency vector reversed/); assert.equal(f.state.calls.length, 0);
}
{
  const f = fixture();
  assert.throws(() => f.reader.read({ panel: f.panel, uiThreadId: 8 }), /confirmed UI thread/);
  assert.equal(f.state.calls.length, 0);
}
{
  const f = fixture(); f.state.changed = true;
  assert.throws(f.run, /World\/army changed/); assert.equal(f.reader.status().last.ok, false);
}
{
  const f = fixture(); f.state.late = true;
  assert.throws(f.run, /phase=native-access; metrics=.*regionQueries/);
  assert.equal(f.reader.status().busy, false);
}
{
  const f = fixture();
  // A type-1 coastal adjacency is outside the land-only graph, not malformed.
  f.set(f.edges[0], 4); f.set(f.edges[0].add(0x1c), 1); f.set(f.edges[0].add(8), 0);
  assert.deepEqual(JSON.parse(JSON.stringify(f.run().range_edges)), [[1, 3], [2, 1], [3, 1]]);
}
{
  const f = fixture(); f.set(f.edges[1].add(8), 0);
  assert.ok(f.run().range_edges.some(e => e[0] === 1 && e[1] === 3), 'Through=0 follows native false/no-block path');
}
{
  const f = fixture(); f.set(f.edges[1].add(8), 2);
  assert.throws(f.run, /Invalid strait through province .*"from":1,"to":3,"type":1,"through":2.*"land":true/);
}
{
  const f = fixture(); f.state.unreadable = 0x222000000n;
  assert.throws(f.run, /Unreadable memory span .*"address":"0x222001000","size":40.*"region":null.*phase=world-and-army; metrics=/);
}
{
  // Frida-owned allocations are retained/readable but hidden from range APIs.
  const f = fixture(); f.state.unreadable = 0x280000000n;
  const graph = f.run();
  assert.equal(graph.count.nativeTagCalls, 2);
  assert.equal(graph.militaryTag, '0x100000200465241');
  assert.equal(graph.range_edges.length, 4);
}
{
  const f = fixture(); f.set(f.world.add(0x1e10), 1);
  assert.throws(f.run, /Daily update is in progress.*phase=world-and-army/);
  assert.equal(f.state.calls.length, 0);
}
{
  const f = fixture(); f.state.dailyDuringRead = true;
  assert.throws(f.run, /Daily update is in progress.*phase=final-validation/);
  assert.equal(f.reader.status().last.ok, false);
}
console.log('native_geography: 15 synthetic graph/ABI/fail-closed checks passed');
