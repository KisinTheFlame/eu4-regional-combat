'use strict';
// Synthetic memory only. No game process, Frida session, or injected script.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_targets.js'), 'utf8');

function fixture() {
  const fields = new Map(), forbidden = new Set();
  const state = { nativeCalls: [], reads: [], changeFow: false, dailyDuringRead: false };
  function val(x) { return x instanceof U64 ? x.n : BigInt(x); }
  class U64 {
    constructor(x) { this.n = val(x); }
    toString(radix = 10) { return this.n.toString(radix); }
    compare(other) { const y = val(other); return this.n < y ? -1 : this.n > y ? 1 : 0; }
  }
  class Pointer extends U64 {
    add(x) { return new Pointer(this.n + val(x)); }
    sub(x) { return new Pointer(this.n - val(x)); }
    equals(x) { return this.compare(x) === 0; }
    isNull() { return this.n === 0n; }
    toString() { return '0x' + this.n.toString(16); }
    get() {
      state.reads.push(this.n);
      assert.ok(!forbidden.has(this.n), 'hidden unit list must not be read');
      return fields.get(this.n) ?? 0n;
    }
    readPointer() { return new Pointer(this.get()); }
    readU64() { return new U64(this.get()); }
    readS32() { return Number(this.get()); }
    readS16() { return this.readS32(); }
    readU8() { return this.readS32(); }
    readByteArray() { return Uint8Array.from('48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 20 80'.split(' ').map(x => parseInt(x, 16))).buffer; }
  }
  const ptr = x => new Pointer(x), set = (p, x) => fields.set(val(p), val(x));
  const base = ptr(0x140000000n), world = ptr(0x200000000n), map = ptr(0x210000000n);
  const manager = ptr(0x220000000n), countries = ptr(0x221000000n), first = ptr(0x240000000n);
  const tags = [0x0100000000424552n, 0x0100000100534143n, 0x0100000200465241n,
    0x0100000300504f52n, 0x0100000400454e47n];
  function tag(p, index) { set(p, tags[index]); set(p.add(4), index); set(p.add(6), 0); set(p.add(7), 1); }
  set(base.add(0x233fe78), world); set(base.add(0x233fed8), map); set(base.add(0x233d8d0), manager);
  set(manager.add(0x118), countries); tag(world.add(0x1e60), 1); set(world.add(0x1dd0), 123);
  [0, 6, 7].forEach((index, i) => set(base.add([0x233d8a4, 0x233d8d8, 0x233d8dc][i]), index));
  const countryObjects = [];
  tags.forEach((_, index) => {
    const c = ptr(0x222000000n + BigInt(index) * 0x10000n); countryObjects.push(c);
    set(countries.add(index * 8), c); tag(c.add(0x20), index);
    const enemyTable = ptr(0x223000000n + BigInt(index) * 0x100n);
    set(c.add(0x1548), enemyTable); set(c.add(0x1554), index === 2 ? 1 : 0); set(enemyTable, 1);
  });
  set(map.add(0x6f0), first); set(map.add(0x6f8), first.add(10 * 0x2e10)); set(world.add(0x1ca8), first);
  const provinces = [];
  for (let id = 0; id < 10; ++id) {
    const p = first.add(id * 0x2e10), g = ptr(0x260000000n + BigInt(id) * 0x1000n);
    provinces.push(p); set(p.add(0x20), id); set(p.add(0x28), g); set(g.add(0x150), id);
    set(g.add(0x228), id > 0 && id !== 8 ? 8 : 0);
    const owner = [1, 4, 5, 6, 9].includes(id) ? 1 : 2;
    const controller = id === 4 ? 2 : id === 5 ? 3 : id === 6 ? 0 : id === 9 ? 4 : owner;
    tag(p.add(0x468), owner); tag(p.add(0x470), controller);
    set(p.add(0x959), 0x20); set(p.add(0x958), id === 3 ? 2 : 0);
  }
  forbidden.add(provinces[3].add(0x350).n); forbidden.add(provinces[8].add(0x350).n);
  const units = [], nodes = [];
  function unit(num, province, owner, opts = {}) {
    const u = ptr(0x230000000n + BigInt(num) * 0x1000n), n = ptr(0x270000000n + BigInt(num) * 0x100n);
    units[num] = u; nodes[num] = n;
    set(u, base.add(opts.fleet ? 0x1cca7e0 : 0x1c42540));
    set(u.add(0x20), BigInt(num) * 0x100000000n + 0x36n); tag(u.add(0xd0), owner);
    set(u.add(0xe8), provinces[province]);
    const reg = ptr(0x280000000n + BigInt(num) * 0x100n);
    set(u.add(0x30), reg); set(u.add(0x38), reg.add(opts.empty ? 0 : 8));
    set(u.add(0x203), opts.retreat ? 1 : 0); set(u.add(0x204), 0); set(u.add(0x207), opts.exiled ? 1 : 0);
    set(n, u); set(n.add(0x10), provinces[province].add(0x350).readPointer()); set(provinces[province].add(0x350), n);
    return u;
  }
  const army = unit(1, 1, 1);
  unit(2, 2, 2); unit(3, 2, 3); unit(4, 2, 2, { retreat: true });
  unit(5, 2, 2, { exiled: true }); unit(6, 2, 2, { empty: true }); unit(7, 2, 2, { fleet: true });
  unit(8, 6, 0, { exiled: true }); // Special tags ignore +207 in native 0x99CA0.
  const fow = { confirmed: true, inProgress: false, fresh: true, source: 'native-0x8275e0-onLeave',
    epoch: 1, revision: 5, sessionId: 'load-1', world: world.toString(), player: '0x' + tags[1].toString(16), day: 123 };
  const context = vm.createContext({ ptr, Uint8Array, Date, Process: {
    arch: 'x64', getCurrentThreadId: () => 7,
    findRangeByAddress: p => ({ base: ptr(p.n & ~0xfffffn), size: 0x100000, protection: 'rw-' })
  }, NativeFunction: function(address, resultType, argumentsTypes) {
    assert.equal(address.n, base.n + 0xd54a60n); assert.equal(resultType, 'uint8');
    assert.deepEqual(Array.from(argumentsTypes), ['pointer', 'pointer']);
    return (a, b) => {
      assert.ok(a.equals(army)); state.nativeCalls.push(b.toString());
      if (state.changeFow) ++fow.revision;
      if (state.dailyDuringRead) set(world.add(0x1e10), 1);
      return b.equals(units[2]) || b.equals(units[8]) ? 1 : 0;
    };
  } });
  vm.runInContext(source, context);
  const reader = context.createTargetReader(base);
  const input = { army, uiThreadId: 7, sessionId: 'load-1', fow: { ...fow }, getFowState: () => fow };
  state.reads.length = 0;
  return { state, reader, input, fow, set, base, world, units, nodes, provinces, countryObjects, forbidden,
    run: () => reader.read(input) };
}

function clean(x) { return JSON.parse(JSON.stringify(x)); }
{
  const f = fixture(), out = f.run();
  assert.equal(out.targets_complete, true, out.reason); assert.equal(out.orders_permitted, false);
  assert.deepEqual(clean(out.enemies).map(e => e.key.id), ['0x200000036', '0x800000036']);
  assert.ok(out.enemies.every(e => e.visible && e.legally_attackable));
  assert.deepEqual(clean(out.provinces).filter(p => p.occupied_by_hostile).map(p => p.id), [4, 6]);
  assert.equal(out.count.nativeHostilityCalls, 3);
  assert.ok(!JSON.stringify(out).includes('0x300000036'), 'friendly identity is not exported');
}
{
  const f = fixture(); f.input.fow = null;
  const out = f.run(); assert.equal(out.targets_complete, false); assert.equal(f.state.nativeCalls.length, 0);
  assert.deepEqual(clean(out.enemies), []); assert.deepEqual(clean(out.provinces), []);
}
{
  const f = fixture(); f.input.fow.day = 122;
  assert.equal(f.run().targets_complete, false); assert.equal(f.state.nativeCalls.length, 0);
}
{
  const f = fixture(); f.state.changeFow = true;
  const out = f.run(); assert.equal(out.targets_complete, false); assert.match(out.reason, /FOW changed/);
  assert.deepEqual(clean(out.enemies), []); assert.equal(out.count, undefined);
}
{
  const f = fixture(); f.set(f.world.add(0x1e10), 1);
  assert.match(f.run().reason, /Daily update/); assert.equal(f.state.nativeCalls.length, 0);
}
{
  const f = fixture(); f.state.dailyDuringRead = true;
  const out = f.run(); assert.equal(out.targets_complete, false); assert.deepEqual(clean(out.enemies), []);
}
{
  const f = fixture(); f.set(f.nodes[2].add(0x10), f.nodes[2]);
  assert.match(f.run().reason, /cyclic/);
}
{
  const f = fixture(); f.set(f.units[2], f.base.add(0x123));
  const out = f.run(); assert.equal(out.targets_complete, false); assert.deepEqual(clean(out.enemies), []);
}
{
  const f = fixture(); f.set(f.countryObjects[2].add(0x1554), -1);
  assert.match(f.run().reason, /Hostility table count/);
}
{
  const f = fixture(); f.input.uiThreadId = 8;
  assert.match(f.run().reason, /Unconfirmed game\/UI thread/); assert.equal(f.state.nativeCalls.length, 0);
}
{
  const f = fixture(); f.input.fow.sessionId = 'previous-load';
  assert.equal(f.run().targets_complete, false); assert.equal(f.state.nativeCalls.length, 0);
}
{
  const f = fixture(); f.set(f.provinces[4].add(0x958), 2);
  assert.match(f.run().reason, /Owned province visibility/);
}
{
  const f = fixture(), rebelKind1 = 0x0101000000424552n;
  f.set(f.countryObjects[0].add(0x20), rebelKind1); f.set(f.countryObjects[0].add(0x26), 1);
  f.set(f.units[8].add(0xd0), rebelKind1); f.set(f.units[8].add(0xd6), 1);
  f.set(f.provinces[6].add(0x470), rebelKind1); f.set(f.provinces[6].add(0x476), 1);
  const out = f.run(); assert.equal(out.targets_complete, true, out.reason);
  assert.ok(out.enemies.some(e => e.key.id === '0x800000036'));
  assert.equal(out.provinces.find(p => p.id === 6).occupied_by_hostile, true);
}
function scope(f, ids) {
  f.input.scope = { ids, world:f.fow.world, day:f.fow.day, player:BigInt(f.fow.player).toString(),
    armyId:f.units[1].add(0x20).readU64().toString(), origin:1,
    provinces:[1,2,3,4,5,6,7,9].map(id=>({id,owned_by_player:[1,4,5,6,9].includes(id)})) };
}
{
  const f=fixture();scope(f,[1,2]);
  for(const id of [3,4,5,6,7,9]) for(const offset of [0x28,0x350,0x470,0x958]) f.forbidden.add(f.provinces[id].add(offset).n);
  const out=f.run();assert.equal(out.targets_complete,true,out.reason);
  assert.deepEqual(clean(out.scope_ids),[1,2]);assert.equal(out.count.scopeProvinceCount,2);
  assert.deepEqual(clean(out.enemies).map(e=>e.key.id),['0x200000036']);
  assert.equal(out.provinces.length,8);assert(out.provinces.every(p=>p.occupied_by_hostile===false));
}
{
  const f=fixture();scope(f,[4,6]);const out=f.run();assert.equal(out.targets_complete,true,out.reason);
  assert.deepEqual(clean(out.provinces).filter(p=>p.occupied_by_hostile).map(p=>p.id),[4,6]);
  assert.deepEqual(clean(out.enemies).map(e=>e.key.id),['0x800000036']);
  assert.equal(out.provinces.find(p=>p.id===1).owned_by_player,true,'origin metadata remains available outside scan');
}
{
  const f=fixture();scope(f,[3]);const out=f.run();assert.equal(out.targets_complete,true,out.reason);
  assert.deepEqual(clean(out.enemies),[]);assert.equal(out.count.visibleUnitNodes,0);
}
for(const mutate of [s=>s.ids=[],s=>s.ids=[1,1],s=>s.day--,s=>s.player='1',
  s=>s.provinces=s.provinces.filter(p=>p.id!==1),s=>s.provinces[0].owned_by_player=false]) {
  const f=fixture();scope(f,[1,2]);mutate(f.input.scope);const out=f.run();
  assert.equal(out.targets_complete,false);assert.deepEqual(clean(out.enemies),[]);assert.deepEqual(clean(out.provinces),[]);
}
{
  const f=fixture();scope(f,[1,2]);assert.equal(f.run().enemies.length,1);
  scope(f,[1]);f.forbidden.add(f.provinces[2].add(0x350).n);
  const out=f.run();assert.equal(out.targets_complete,true,out.reason);assert.deepEqual(clean(out.enemies),[],'no retained enemy outside current geographic scope');
}
{
  const f=fixture();scope(f,[8]);f.input.scope.provinces.push({id:8,owned_by_player:false});
  assert.match(f.run().reason,/inadmissible land/);
}
console.log('native_targets: 24 synthetic visibility/hostility/lifecycle/scope checks passed');
