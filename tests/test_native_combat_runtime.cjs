'use strict';
// Execute the real coordinator against synthetic native memory and writer/reader.
// This verifies protocol/lifetime boundaries; it is not an in-game acceptance test.
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_combat_runtime.js'), 'utf8');
function fixture(options = {}) {
  const memory = new Map(), hooks = new Map(), events = [], state = { tid: 7, calls: [], revoked: [], hidden: false, moved: false, eligible: true, paused: false, reads: 0 };
  const value = x => x instanceof U64 ? x.n : BigInt(x);
  class U64 { constructor(n) { this.n = value(n); } toString(radix = 10) { return this.n.toString(radix); } }
  class Pointer extends U64 {
    add(n) { return new Pointer(this.n + value(n)); } isNull() { return this.n === 0n; }
    equals(n) { return this.n === value(n); } toString() { return '0x' + this.n.toString(16); }
    toUInt32() { return Number(BigInt.asUintN(32, this.n)); }
    read(size) { let n = 0n; for (let i = 0; i < size; i++) n |= BigInt(memory.get(this.n + BigInt(i)) || 0) << BigInt(i * 8); return n; }
    write(n, size) { n = BigInt.asUintN(size * 8, value(n)); for (let i = 0; i < size; i++) memory.set(this.n + BigInt(i), Number((n >> BigInt(i * 8)) & 255n)); }
    readPointer() { return new Pointer(this.read(8)); } readU64() { return new U64(this.read(8)); }
    readS32() { return Number(BigInt.asIntN(32, this.read(4))); } readS16() { return Number(BigInt.asIntN(16, this.read(2))); }
    readU8() { return Number(this.read(1)); }
    readByteArray(n) { return Uint8Array.from(Array.from({ length: n }, (_, i) => this.add(i).readU8())).buffer; }
    writePointer(n) { this.write(n, 8); } writeU64(n) { this.write(n, 8); } writeS32(n) { this.write(n, 4); } writeU8(n) { this.write(n, 1); }
    writeByteArray(bytes) { bytes.forEach((n, i) => this.add(i).writeU8(n)); }
  }
  const ptr = n => new Pointer(n), uint64 = n => new U64(n), base = ptr(0x140000000n), world = ptr(0x200000000n), army = ptr(0x230000000n);
  const countryManager = ptr(0x240000000n), countries = ptr(0x250000000n), country = ptr(0x260000000n), node = ptr(0x270000000n);
  const armyId = '0x19d300000036', tag = '0x010000b900534143';
  base.add(0x233fe78).writePointer(world); world.add(0x1e60).writeU64(tag); world.add(0x1dd0).writeS32(100); world.add(0x23a6).writeU8(1);
  base.add(0x233d8d0).writePointer(countryManager); countryManager.add(0x118).writePointer(countries);
  countries.add(185 * 8).writePointer(country); country.add(0x20).writeU64(tag); country.add(0xd18).writePointer(node);
  node.writePointer(army); army.writePointer(base.add(0x1c42540)); army.add(0x20).writeU64(armyId); army.add(0xd0).writeU64(tag);
  for (const match of source.matchAll(/\[(0x[0-9a-f]+), '([0-9a-f ]+)'\]/g)) base.add(parseInt(match[1])).writeByteArray(match[2].split(' ').map(x => parseInt(x, 16)));
  const createNativeSnapshot = () => ({ read(input) {
    state.reads++;
    if (!input.getFowState().confirmed) return { snapshot_complete: false, reason: 'FOW unavailable' };
    return { snapshot_complete: true, orders_permitted: false, range: [1, 2, 3], evidence: { own_target_scan_eligible: true },
      snapshot: { day: world.add(0x1dd0).readS32(), paused: state.paused, army: { key: { id: uint64(armyId).toString(), generation: input.armyGeneration }, can_accept_orders: false },
        provinces: [{ id: 1, owned_by_player: true, occupied_by_hostile: false }, { id: 3, owned_by_player: true, occupied_by_hostile: state.lost === true }],
        enemies: state.hidden ? [] : [{ key: { id: '99', generation: '0' }, province: state.moved ? 2 : 3, visible: true, legally_attackable: true }] } };
  } });
  const createNativeOrders = () => ({ inspect: () => ({ eligible: state.eligible && !state.paused, reason: state.paused ? 'Paused' : state.eligible ? null : 'Has followers' }), status: () => ({ busy: false }),
    revoke(id, reason) { state.revoked.push({ id, reason }); }, execute(input) {
      assert.equal(input.guard().authorized, true); state.calls.push(input.action);
      // Own native mutations must not disable the active controller.
      invoke(0xd50340, [army]);
      return { accepted: true, mutated: true, quarantined: false };
    } });
  const sandbox = { Process: { id: 123, arch: 'x64', getCurrentThreadId: () => state.tid }, ptr, uint64, Uint8Array, createNativeSnapshot, createNativeOrders,
    Interceptor: { attach(p, callback) { hooks.set(p.toString(), callback); return { detach() { hooks.delete(p.toString()); } }; } } };
  vm.createContext(sandbox); vm.runInContext(source, sandbox);
  const runtime = sandbox.createCombatRuntime({ base, path: 'C:/work/game-stage/eu4.exe' }, {
    emit: e => events.push(e), disableSettings: () => {}, clearSettings: () => {}, restoreSettings: () => {}, singlePlayerConfirmed: true, ...options });
  function invoke(rva, args = []) { const hook = hooks.get(base.add(rva).toString()), cx = {}; hook.onEnter.call(cx, args); hook.onLeave.call(cx, ptr(0)); }
  const toggle = (enabled = true) => runtime.onSettings({ event: 'toggle', enabled, army: army.toString(), opaqueId: armyId.slice(2), radius: 5, centerProvinceId: 1 });
  const refresh = () => invoke(0x8275e0);
  runtime.pump(7); refresh(); toggle(); runtime.pump(7);
  return { runtime, state, world, army, node, country, events, hooks, ptr, base, invoke, refresh, toggle, armyId: uint64(armyId).toString() };
}
let count = 0;
function test(name, fn) { fn(); count++; console.log('ok ' + name); }
test('daily due emits once independent of visible army panel', () => {
  const f = fixture(); f.runtime.pump(7); f.runtime.pump(7);
  assert.equal(f.events.filter(e => e.event === 'combat-due').length, 1);
  f.world.add(0x1dd0).writeS32(124); f.runtime.pump(7);
  assert.equal(f.events.filter(e => e.event === 'combat-due').length, 1, 'no current FOW certificate');
  f.refresh(); f.runtime.pump(7); assert.equal(f.events.filter(e => e.event === 'combat-due').length, 2);
});
test('current snapshot produces command token and own write remains enabled', () => {
  const f = fixture(), s = f.runtime.snapshot({ armyId: f.armyId }); assert.equal(s.orders_permitted, true);
  const r = f.runtime.command({ armyId: f.armyId, token: s.token, action: 'move', destination: 3 });
  assert.equal(r.accepted, true); assert.deepEqual(f.state.calls, ['move']); assert.equal(f.runtime.status().configs[0].enabled, true);
  assert.match(f.runtime.command({ armyId: f.armyId, token: s.token, action: 'move', destination: 3 }).reason, /consumed/);
});
for (const flag of ['hidden', 'moved']) test('enemy ' + flag + ' cancels stale destination before writer', () => {
  const f = fixture(), s = f.runtime.snapshot({ armyId: f.armyId }); f.state[flag] = true;
  assert.equal(f.runtime.command({ armyId: f.armyId, token: s.token, action: 'move', destination: 3 }).accepted, false);
  assert.deepEqual(f.state.calls, []);
});
test('day advancement rejects old command token', () => {
  const f = fixture(), s = f.runtime.snapshot({ armyId: f.armyId }); f.world.add(0x1dd0).writeS32(124); f.refresh();
  assert.match(f.runtime.command({ armyId: f.armyId, token: s.token, action: 'move', destination: 3 }).reason, /Stale/);
});
test('button off preserves cancellation receipt and only permits Stop', () => {
  const f = fixture(); f.army.add(0x110).writeS32(1); f.toggle(false); assert.equal(f.runtime.status().configs[0].stopPending, true); assert.equal(f.state.revoked.length, 0);
  let s = f.runtime.snapshot({ armyId: f.armyId });
  assert.match(f.runtime.command({ armyId: f.armyId, token: s.token, action: 'move', destination: 3 }).reason, /Stale/);
  s = f.runtime.snapshot({ armyId: f.armyId });
  assert.equal(f.runtime.command({ armyId: f.armyId, token: s.token, action: 'stop' }).accepted, true);
  assert.equal(f.runtime.status().configs[0].stopPending, false);
});
test('configuration change invalidates old token without revoking owned route', () => {
  const f = fixture(), s = f.runtime.snapshot({ armyId: f.armyId });
  f.runtime.onSettings({ event: 'settings-applied', enabled: true, army: f.army.toString(), opaqueId: BigInt(f.armyId).toString(16), radius: 6, centerProvinceId: 1 });
  assert.match(f.runtime.command({ armyId: f.armyId, token: s.token, action: 'move', destination: 3 }).reason, /Unknown/);
  assert.equal(f.state.revoked.length, 0);
});
test('external low-level path mutation disables and revokes', () => {
  const f = fixture(); f.invoke(0xd50340, [f.army]);
  assert.equal(f.runtime.status().configs[0].enabled, false); assert.equal(f.state.revoked.length, 1);
});
test('queued external move disables before it executes even if same destination', () => {
  const f = fixture(), command = f.ptr(0x290000000n); command.writePointer(f.base.add(0x1d1d3f8)); command.add(0x58).writeU64(f.armyId);
  f.invoke(0x14ca2d0, [f.ptr(0), command]); assert.equal(f.runtime.status().configs[0].enabled, false);
});
test('fresh roster removal disables without accepting cached pointer', () => {
  const f = fixture(); f.country.add(0xd18).writePointer(0); f.world.add(0x1dd0).writeS32(124); f.refresh(); f.runtime.pump(7);
  assert.equal(f.runtime.status().configs[0].enabled, false); assert.deepEqual(f.state.calls, []);
});
test('duplicate/cyclic roster fails closed', () => {
  const f = fixture(); f.node.add(0x10).writePointer(f.node);
  assert.throws(() => f.runtime.snapshot({ armyId: f.armyId }), /cycle/);
});
test('singleplayer assertion absent keeps orders blocked', () => {
  const f = fixture({ singlePlayerConfirmed: false }), s = f.runtime.snapshot({ armyId: f.armyId });
  assert.equal(s.orders_permitted, false);
  assert.match(f.runtime.command({ armyId: f.armyId, token: s.token, action: 'move', destination: 3 }).reason, /Stale/);
});
test('load entry immediately rotates session and clears all bindings', () => {
  const f = fixture(), before = f.runtime.status().sessionId;
  f.runtime.onSaveEvent({ event: 'load-start' }); assert.notEqual(f.runtime.status().sessionId, before); assert.equal(f.runtime.status().configs.length, 0);
  assert.throws(() => f.runtime.restore({ sessionId: before, configs: [] }), /boundary/);
  f.runtime.onSaveEvent({ event: 'load-success' });
  assert.throws(() => f.runtime.restore({ sessionId: before, configs: [] }), /session/);
});
test('restoration resolves only live unique own land IDs and freezes persistent generation0', () => {
  const f = fixture();
  f.runtime.onSaveEvent({ event: 'load-start' }); f.runtime.onSaveEvent({ event: 'load-success' });
  const result = f.runtime.restore({ sessionId: f.runtime.status().sessionId, configs: [
    { army_id: f.armyId, generation: '0', enabled: true, center: 2, radius: 7 },
    { army_id: '55', generation: '0', enabled: true, center: 2, radius: 7 }] });
  assert.equal(result.restored, 1); assert.equal(f.runtime.freeze().armies[0].generation, '0');
  assert.equal(f.runtime.freeze().armies[0].center, 2);
});
test('late restoration never overwrites a newer UI task configuration', () => {
  const f = fixture(), before = f.runtime.freeze();
  assert.throws(() => f.runtime.restore({ sessionId: f.runtime.status().sessionId, configs: [] }), /newer task/);
  assert.deepEqual(f.runtime.freeze(), before);
});
test('daily update and wrong thread refuse snapshot', () => {
  const f = fixture(); f.world.add(0x1e10).writeU8(1); assert.throws(() => f.runtime.snapshot({ armyId: f.armyId }), /boundary/);
  f.world.add(0x1e10).writeU8(0); f.state.tid = 8; assert.throws(() => f.runtime.snapshot({ armyId: f.armyId }), /boundary/);
});
test('disposal revokes configs and detaches every owned hook', () => {
  const f = fixture(), proof = f.runtime.disposeOnUi(); assert.equal(proof.safeToUnload, true); assert.equal(f.hooks.size, 0);
  assert.throws(() => f.runtime.snapshot({ armyId: f.armyId }), /boundary/);
});
test('original engine forwarding failure suspends combat until script restart', () => {
  const f = fixture(); f.runtime.boundaryFailure('forward-fault'); const session = f.runtime.status().sessionId;
  f.runtime.boundaryFailure('forward-fault'); assert.equal(f.runtime.status().sessionId,session,'repeated errors do not spam session changes');
  assert.equal(f.runtime.status().boundaryFailed,'forward-fault');assert.equal(f.runtime.status().configs.length,0);
  f.toggle();assert.equal(f.runtime.status().configs.length,0);
  assert.throws(()=>f.runtime.snapshot({armyId:f.armyId}),/boundary/);
  assert.equal(f.runtime.disposeOnUi().safeToUnload,true);
});
for (const flag of ['paused','eligible']) test(flag + ' preflight skips all full-world and route work while blocked', () => {
  const f = fixture(); f.state[flag] = flag === 'paused';
  const blocked=f.runtime.snapshot({armyId:f.armyId}); assert.equal(blocked.snapshot_complete,false);
  assert.equal(blocked.phase,'order-eligibility');assert.equal(f.state.reads,0);assert.equal(blocked.evidence.decision_scan_skipped,true);
  f.state[flag] = flag !== 'paused';
  assert.equal(f.runtime.snapshot({armyId:f.armyId}).snapshot_complete,true);assert.equal(f.state.reads,1);
});
test('button off while already idle completes without snapshot, route query or native Stop', () => {
  const f=fixture(); f.state.paused=true; f.toggle(false);
  const result=f.runtime.snapshot({armyId:f.armyId});
  assert.equal(result.cancellation_complete,true);assert.equal(f.runtime.status().configs[0].stopPending,false);
  assert.deepEqual(f.state.calls,[]);assert.equal(f.state.reads,0);
  assert.equal(f.events.at(-1).event,'combat-disabled');assert.equal(f.events.at(-1).reason,'button-off-idle');
  assert.equal(f.state.revoked.at(-1).reason,'button-off-idle');
});
test('zero path count with nonempty endpoint cannot complete idle cancellation', () => {
  const f=fixture(); f.army.add(0x100).writePointer(f.ptr(0x290000000n));f.toggle(false);
  f.state.paused=true;
  const result=f.runtime.snapshot({armyId:f.armyId});assert.equal(result.cancellation_complete,undefined);
  assert.equal(f.runtime.status().configs[0].stopPending,true);assert.equal(f.state.revoked.length,0);
});
console.log(count + ' native combat runtime tests passed');
