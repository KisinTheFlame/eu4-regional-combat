'use strict';
// Synthetic Frida memory/native calls only. Tests cannot attach to a process.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_orders.js'), 'utf8');
function fixture() {
  const memory = new Map(), state = { tid: 7, paused: false, calls: [], routeCalls: 0, cleanup: 0,
    mode: 'normal', poison: false, authorized: true, guardCalls: 0, serial: 0x500000000n };
  const value = n => n instanceof U64 ? n.n : BigInt(n);
  class U64 {
    constructor(n) { this.n = value(n); }
    compare(n) { n = value(n); return this.n < n ? -1 : this.n > n ? 1 : 0; }
    equals(n) { return this.compare(n) === 0; }
    toString() { return this.n.toString(); }
  }
  class Pointer extends U64 {
    add(n) { return new Pointer(this.n + value(n)); }
    sub(n) { return new Pointer(this.n - value(n)); }
    isNull() { return this.n === 0n; }
    toString() { return '0x' + this.n.toString(16); }
    read(size) { let n = 0n; for (let i = 0; i < size; i++) n |= BigInt(memory.get(this.n + BigInt(i)) || 0) << BigInt(8 * i); return n; }
    write(n, size) { n = BigInt.asUintN(size * 8, value(n)); for (let i = 0; i < size; i++) memory.set(this.n + BigInt(i), Number((n >> BigInt(8 * i)) & 255n)); }
    readPointer() { return new Pointer(this.read(8)); }
    readU64() { return new U64(this.read(8)); }
    readS32() { return Number(BigInt.asIntN(32, this.read(4))); }
    readS16() { return Number(BigInt.asIntN(16, this.read(2))); }
    readU8() { return Number(this.read(1)); }
    readByteArray(n) { return Uint8Array.from(Array.from({ length: n }, (_, i) => this.add(i).readU8())).buffer; }
    writePointer(n) { this.write(n, 8); }
    writeU64(n) { this.write(n, 8); }
    writeS32(n) { this.write(n, 4); }
    writeU8(n) { this.write(n, 1); }
    writeByteArray(a) { a.forEach((n, i) => this.add(i).writeU8(n)); }
  }
  const ptr = n => new Pointer(n), uint64 = n => new U64(n);
  const base = ptr(0x140000000n), world = ptr(0x200000000n), army = ptr(0x230000000n);
  const manager = ptr(0x240000000n), pause = ptr(0x250000000n), origin = ptr(0x260000000n);
  function alloc() { const p = ptr(state.serial); state.serial += 0x100n; return p; }
  function list(ids, nodes) {
    nodes ||= ids.map(() => alloc()); const header = army.add(0x100);
    header.writeByteArray(new Array(0x18).fill(0));
    ids.forEach((id, i) => { nodes[i].writeS32(id); nodes[i].add(8).writePointer(i ? nodes[i - 1] : 0); nodes[i].add(0x10).writePointer(nodes[i + 1] || 0); });
    header.writePointer(nodes[0] || 0); header.add(8).writePointer(nodes.at(-1) || 0); header.add(0x10).writeS32(ids.length); return nodes;
  }
  const id = '0xfedcba9800000036', tag = '0x010000b900534143';
  base.add(0x233fe78).writePointer(world); world.add(0x1e60).writeU64(tag); world.add(0x1dd0).writeS32(56678904);
  world.add(0x1e00).writePointer(manager); manager.writePointer(base.add(0x1cb8460)); manager.add(0x418).writePointer(pause); pause.add(0x50).writePointer(manager);
  army.writePointer(base.add(0x1c42540)); army.add(0x20).writeU64(id); army.add(0xd0).writeU64(tag);
  army.add(0xe8).writePointer(origin); origin.add(0x20).writeS32(1);
  army.add(0x30).writePointer(ptr(0x270000000n)); army.add(0x38).writePointer(ptr(0x270000008n)); list([]);
  for (const [r, bytes] of [
    [0xd50340, '48 89 5c 24 20 44 88 44 24 18 48 89 54 24 10 55'],
    [0xd4fcb0, '48 89 5c 24 10 55 56 57 41 54 41 55 41 56 41 57'],
    [0x7e01b0, '40 53 48 83 ec 20 80 79 48 00 48 8b d9 74 0e']]) base.add(r).writeByteArray(bytes.split(' ').map(x => parseInt(x, 16)));
  const Process = { getCurrentThreadId: () => state.tid, findRangeByAddress: p => p.isNull() ? null : { base: ptr(0x100000000n), size: 0x1000000000, protection: 'rw-' } };
  function NativeFunction(p, result, args, options) {
    assert.equal(options.abi, 'win64'); assert.equal(options.scheduling, 'exclusive');
    if (p.equals(base.add(0x7e01b0))) return () => Number(state.paused);
    assert.equal(result, 'void');
    if (p.equals(base.add(0xd50340))) {
      assert.deepEqual(Array.from(args), ['pointer', 'pointer', 'uint8', 'uint8']);
      return (a, temporary, replace, reason) => {
        state.calls.push('move'); assert(a.equals(army)); assert.equal(replace, 1); assert.equal(reason, 0);
        assert.equal(temporary, state.privatePath);
        list(state.mode === 'partial' ? [2] : state.mode === 'wrongTail' ? [2, 4] : [2, state.goal]);
        if (state.mode === 'dayChanged') world.add(0x1dd0).writeS32(56678928);
        if (state.mode === 'epochChanged') state.authorized = false;
        if (state.mode === 'nativeThrows') throw Error('Native exception after copy');
      };
    }
    assert(p.equals(base.add(0xd4fcb0))); assert.deepEqual(Array.from(args), ['pointer', 'uint8', 'uint8']);
    return (a, reason, context) => { state.calls.push('stop'); assert(a.equals(army)); assert.equal(reason, 0); assert.equal(context, 0); if (state.mode !== 'stopFailed') list([]); };
  }
  function createNativeRoutesModule() {
    return { status: () => ({ poisoned: state.poison }), withRoute(input, consume) {
      state.routeCalls++; state.goal = input.goals[0];
      if (state.mode === 'noRoute') return { routes_complete: true, consumed: false };
      if (state.mode === 'queryChanged') world.add(0x1dd0).writeS32(56678928);
      if (state.mode === 'revokeAfterQuery') state.authorized = false;
      state.privatePath = alloc();
      let result;
      try { result = consume({ list: state.privatePath, ids: state.goal === 1 ? [] : [2, state.goal], origin: 1, destination: state.goal }); }
      catch (e) { return { routes_complete: false, reason: String(e) }; }
      finally { state.cleanup++; }
      if (state.mode === 'cleanupFailed') { state.poison = true; return { routes_complete: false, reason: 'Unsafe output cleanup' }; }
      return { routes_complete: true, consumed: true, result };
    } };
  }
  const sandbox = { Process, NativeFunction, ptr, uint64, Uint8Array, createNativeRoutesModule };
  vm.createContext(sandbox); vm.runInContext(source, sandbox);
  const writer = sandbox.createNativeOrders({ base, path: 'C:/work/game-stage/eu4.exe' });
  const input = { world, army, armyId: id, uiThreadId: 7, action: 'move', destination: 3,
    token: { sessionId: 's1', armyGeneration: 1, taskRevision: 1, manualEpoch: 0, sequence: '1' } };
  input.guard = () => { state.guardCalls++; return { authorized: state.authorized, token: input.token }; };
  function idleMission() {
    const mission = alloc(), vtable = base.add(0x1d1e800);
    base.add(0x2340020).writePointer(mission); army.add(0x1f8).writePointer(mission); mission.writePointer(vtable);
    vtable.add(0x50).writePointer(base.add(0x8f480)); vtable.add(0x78).writePointer(base.add(0x8f450)); vtable.add(0x80).writePointer(base.add(0x8f450));
    base.add(0x8f480).writeByteArray([0x33, 0xc0, 0xc3]); base.add(0x8f450).writeByteArray([0x32, 0xc0, 0xc3]); return mission;
  }
  return { writer, input, state, army, world, origin, list, ptr, base, idleMission };
}
let checks = 0;
function test(name, fn) { fn(); checks++; process.stdout.write('ok ' + name + '\n'); }
test('pure eligibility query never asks routefinder or mutators', () => {
  const f = fixture(); assert.equal(f.writer.inspect(f.input).eligible, true); assert.equal(f.state.routeCalls, 0); assert.deepEqual(f.state.calls, []);
});
test('complete native install uses exact ABI and receipt after cleanup', () => {
  const f = fixture(), r = f.writer.execute(f.input); assert.equal(r.accepted, true); assert.equal(r.mutated, true);
  assert.deepEqual(Array.from(r.receipt.path), [2, 3]); assert.equal(r.receipt.armyId, '18364758542507835446');
  assert.deepEqual(f.state.calls, ['move']); assert.equal(f.state.cleanup, 1); assert.equal(f.writer.status().receipts, 1);
});
for (const [offset, label] of [[0x202, 'lock'], [0x203, 'retreat'], [0x204, 'shattered'], [0x207, 'exile']])
  test(label + ' blocks native calls without clearing flag', () => { const f = fixture(); f.army.add(offset).writeU8(1); const r = f.writer.execute(f.input); assert.equal(r.accepted, false); assert.equal(f.army.add(offset).readU8(), 1); assert.deepEqual(f.state.calls, []); });
for (const offset of [0xc0, 0xc8, 0x50, 0x58, 0x98, 0xa0, 0x1f8])
  test('unknown context ' + offset.toString(16) + ' blocks writes', () => { const f = fixture(); f.army.add(offset).writePointer(f.ptr(0x280000000n)); assert.equal(f.writer.execute(f.input).accepted, false); assert.deepEqual(f.state.calls, []); });
test('native associated vector, paused, daily update and wrong thread block writes', () => {
  for (const change of [f => f.army.add(0xa8).writePointer(f.ptr(0x280000000n)), f => { f.state.paused = true; }, f => f.world.add(0x1e10).writeU8(1), f => { f.state.tid = 8; }]) {
    const f = fixture(); change(f); assert.equal(f.writer.execute(f.input).accepted, false); assert.deepEqual(f.state.calls, []);
  }
});
test('wrong exact identity, owner and empty army block writes', () => {
  for (const change of [f => { f.input.armyId = Number(BigInt(f.input.armyId)); }, f => f.army.add(0xd0).writeU64(5), f => f.army.add(0x38).writePointer(f.army.add(0x30).readPointer())]) {
    const f = fixture(); change(f); assert.equal(f.writer.execute(f.input).accepted, false); assert.deepEqual(f.state.calls, []);
  }
});
test('unowned manual route cannot be replaced or stopped', () => {
  const f = fixture(); f.list([2, 3]); assert.equal(f.writer.execute(f.input).accepted, false); f.input.action = 'stop';
  assert.equal(f.writer.execute(f.input).accepted, false); assert.deepEqual(f.state.calls, []);
});
test('receipt cancellation accepts newer task revision but requires current token', () => {
  const f = fixture(); assert.equal(f.writer.execute(f.input).accepted, true); f.input.action = 'stop'; f.input.token.sequence = '2'; f.input.token.taskRevision++;
  assert.equal(f.writer.execute(f.input).accepted, true); assert.deepEqual(f.state.calls, ['move', 'stop']); assert.equal(f.writer.status().receipts, 0);
});
test('legitimate progress is exact remaining node suffix with previous origin', () => {
  const f = fixture(); const r = f.writer.execute(f.input); f.origin.add(0x20).writeS32(2); f.list([3], [f.ptr(r.receipt.nodes[1])]);
  f.input.action = 'stop'; f.input.token.sequence = 2; assert.equal(f.writer.execute(f.input).accepted, true);
});
test('same path IDs with replaced nodes cannot inherit ownership', () => {
  const f = fixture(); assert.equal(f.writer.execute(f.input).accepted, true); f.list([2, 3]); f.input.action = 'stop'; f.input.token.sequence = 2;
  assert.equal(f.writer.execute(f.input).accepted, false); assert.deepEqual(f.state.calls, ['move']);
});
test('manual epoch, session or generation revokes cancellation', () => {
  for (const k of ['manualEpoch', 'armyGeneration', 'sessionId']) { const f = fixture(); assert.equal(f.writer.execute(f.input).accepted, true); f.input.action = 'stop'; f.input.token.sequence = 2; f.input.token[k] = k === 'sessionId' ? 's2' : 9; assert.equal(f.writer.execute(f.input).accepted, false); assert.deepEqual(f.state.calls, ['move']); }
});
test('explicit revoke never issues stop and removes receipt', () => {
  const f = fixture(); assert.equal(f.writer.execute(f.input).accepted, true); assert.equal(f.writer.revoke(f.input.armyId).revoked, true);
  f.input.action = 'stop'; f.input.token.sequence = 2; assert.equal(f.writer.execute(f.input).accepted, false); assert.deepEqual(f.state.calls, ['move']);
});
test('replayed accepted sequence never issues duplicate move', () => {
  const f = fixture(); assert.equal(f.writer.execute(f.input).accepted, true); const r = f.writer.execute(f.input); assert.equal(r.accepted, false); assert.match(r.reason, /Replayed/); assert.deepEqual(f.state.calls, ['move']);
});
for (const mode of ['queryChanged', 'revokeAfterQuery', 'noRoute'])
  test(mode + ' refuses before mutation', () => { const f = fixture(); f.state.mode = mode; const r = f.writer.execute(f.input); assert.equal(r.accepted, false); assert.equal(r.mutated, false); assert.equal(r.quarantined, false); assert.deepEqual(f.state.calls, []); });
for (const mode of ['partial', 'wrongTail', 'dayChanged', 'epochChanged', 'nativeThrows', 'cleanupFailed'])
  test(mode + ' quarantines postcall failure with no blind rollback or retry', () => { const f = fixture(); f.state.mode = mode; const r = f.writer.execute(f.input); assert.equal(r.accepted, false); assert.equal(r.mutated, true); assert.equal(r.quarantined, true); assert.equal(f.writer.execute(f.input).accepted, false); assert.deepEqual(f.state.calls, ['move']); assert.equal(f.state.cleanup, 1); });
test('stop failure quarantines rather than accepting void return', () => {
  const f = fixture(); assert.equal(f.writer.execute(f.input).accepted, true); f.state.mode = 'stopFailed'; f.input.action = 'stop'; f.input.token.sequence = 2;
  const r = f.writer.execute(f.input); assert.equal(r.accepted, false); assert.equal(r.quarantined, true); assert.deepEqual(f.state.calls, ['move', 'stop']);
});
test('zero-edge destination is an acknowledged noop', () => {
  const f = fixture(); f.input.destination = 1; const r = f.writer.execute(f.input); assert.equal(r.accepted, true); assert.equal(r.mutated, false); assert.deepEqual(f.state.calls, []);
});
test('locked cancellation defers and keeps receipt until unlock', () => {
  const f = fixture(); assert.equal(f.writer.execute(f.input).accepted, true); f.input.action = 'stop'; f.input.token.sequence = 2; f.army.add(0x202).writeU8(1);
  assert.equal(f.writer.execute(f.input).accepted, false); assert.equal(f.writer.status().receipts, 1); f.army.add(0x202).writeU8(0); assert.equal(f.writer.execute(f.input).accepted, true);
});
test('corrupt native path tombstone blocks read and mutation', () => {
  const f = fixture(); const nodes = f.list([2, 3]); nodes[0].add(0x18).writeU8(1); assert.equal(f.writer.inspect(f.input).eligible, false); assert.equal(f.writer.execute(f.input).accepted, false); assert.deepEqual(f.state.calls, []);
});
test('constructor idle singleton is allowed and preserved without calling its virtual methods', () => {
  const f = fixture(), mission = f.idleMission(); assert.equal(f.writer.inspect(f.input).eligible, true);
  assert.equal(f.writer.execute(f.input).accepted, true); assert(f.army.add(0x1f8).readPointer().equals(mission));
  f.input.action = 'stop'; f.input.token.sequence = 2; assert.equal(f.writer.execute(f.input).accepted, true);
  assert(f.army.add(0x1f8).readPointer().equals(mission)); assert.deepEqual(f.state.calls, ['move', 'stop']);
});
test('idle-looking non-singleton and altered zero leaf remain blocked', () => {
  for (const change of [f => f.base.add(0x2340020).writePointer(0), f => f.base.add(0x8f480).writeU8(0xb8),
    f => f.base.add(0x1d1e800 + 0x50).writePointer(f.base.add(0x8f450)), f => f.base.add(0x1d1e800 + 0x80).writePointer(f.base.add(0x955a0))]) {
    const f = fixture(); f.idleMission(); change(f); assert.equal(f.writer.inspect(f.input).eligible, false);
    assert.equal(f.writer.execute(f.input).accepted, false); assert.deepEqual(f.state.calls, []);
  }
});
test('allocated but empty native associated vector is accepted', () => {
  const f = fixture(); f.army.add(0xa8).writePointer(f.ptr(0x280000000n)); f.army.add(0xb0).writePointer(f.ptr(0x280000000n)); f.army.add(0xb8).writePointer(f.ptr(0x280000080n));
  assert.equal(f.writer.inspect(f.input).eligible, true); assert.equal(f.writer.execute(f.input).accepted, true);
});
process.stdout.write(checks + ' native-order tests passed\n');
