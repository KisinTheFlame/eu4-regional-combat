'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_save_observer.js'), 'utf8');
function fixture({ badPrefix = false, failAttach = 0 } = {}) {
  const bytes = new Map(), hooks = new Map(), events = [];
  const state = { pins: 0, tid: 7, failDetach: false, pathReads: 0 };
  class Pointer {
    constructor(x) { this.n = x instanceof Pointer ? x.n : BigInt(x); }
    add(x) { return new Pointer(this.n + BigInt(x)); }
    sub(x) { return new Pointer(this.n - (x instanceof Pointer ? x.n : BigInt(x))); }
    compare(x) { return this.n === x.n ? 0 : this.n < x.n ? -1 : 1; }
    equals(x) { return this.n === x.n; }
    isNull() { return this.n === 0n; }
    toString(radix) { return radix ? this.n.toString(radix) : '0x' + this.n.toString(16); }
    toUInt32() { return Number(BigInt.asUintN(32, this.n)); }
    toInt32() { return Number(BigInt.asIntN(32, this.n)); }
    readU8() { return bytes.get(this.n) || 0; }
    readU64() {
      let n = 0n; for (let i = 7; i >= 0; --i) n = n * 256n + BigInt(bytes.get(this.n + BigInt(i)) || 0);
      return { toString: () => n.toString() };
    }
    readPointer() { return new Pointer(this.readU64().toString()); }
    readS32() { return Number(BigInt.asIntN(32, BigInt(this.readU64().toString()))); }
    readByteArray(size) { return Uint8Array.from(Array.from({ length: size }, (_, i) => bytes.get(this.n + BigInt(i)) || 0)).buffer; }
    readUtf8String(size) { ++state.pathReads; return Buffer.from(this.readByteArray(size)).toString('utf8'); }
  }
  const ptr = x => new Pointer(x);
  const write = (p, values) => values.forEach((v, i) => bytes.set(p.n + BigInt(i), v));
  const set64 = (p, v) => { let n = v instanceof Pointer ? v.n : BigInt(v); for (let i = 0; i < 8; ++i) { bytes.set(p.n + BigInt(i), Number(n & 255n)); n >>= 8n; } };
  const base = ptr(0x140000000n), world = ptr(0x200000000n), req = ptr(0x210000000n), from = ptr(0x220000000n), to = ptr(0x230000000n);
  for (const [rva, hex] of [
    [0x5cbde0, '48 89 5c 24 10 57 48 83 ec 20 48 8b f9 e8 be 49'],
    [0x5c6500, '48 89 5c 24 10 48 89 74 24 18 57 41 54 41 55 41'],
    [0x5c7ac0, '48 89 5c 24 18 48 89 74 24 20 57 41 54 41 55 41'],
    [0x1715bb0, '48 89 5c 24 08 48 89 74 24 10 48 89 7c 24 20 55']
  ]) write(base.add(rva), hex.split(' ').map(x => parseInt(x, 16)));
  if (badPrefix) write(base.add(0x5cbde0), [0]);
  set64(base.add(0x233fe78), world); set64(world.add(0x1dd0), 123);
  write(req, Array.from(Buffer.from('test-save\0'))); set64(req.add(0x10), 9); set64(req.add(0x18), 15);
  write(from, Array.from(Buffer.from('save games/test-save.tmp\0')));
  write(to, Array.from(Buffer.from('save games/test-save.eu4\0')));
  const rpc = {};
  const context = vm.createContext({ Uint8Array, Promise, setImmediate, rpc, send: e => events.push(e),
    Process: { arch: 'x64', getCurrentThreadId: () => state.tid,
      enumerateModules: () => [{ base, size: 0x3000000, path: 'C:\\fixture\\work\\game-stage\\eu4.exe' }],
      findRangeByAddress: p => ({ base: ptr(p.n & ~255n), size: 256, protection: 'rw-' }) },
    Script: { pin() { ++state.pins; }, unpin() { assert.ok(state.pins > 0); --state.pins; } },
    Interceptor: { attach(address, handler) {
      const rva = Number(address.n - base.n); if (rva === failAttach) throw Error('mock attach');
      hooks.set(rva, handler); return { detach() { if (state.failDetach) throw Error('mock detach'); hooks.delete(rva); } };
    }, flush() {} }
  });
  vm.runInContext(source, context);
  function enter(rva, args = [req], caller = 0x1234) {
    const invocation = { returnAddress: base.add(caller) }; hooks.get(rva).onEnter.call(invocation, args); return invocation;
  }
  function leave(rva, invocation, result = 0) { hooks.get(rva).onLeave.call(invocation, ptr(result)); }
  return { rpc: rpc.exports, state, events, hooks, req, from, to, ptr, write, set64, enter, leave };
}
async function main() {
  assert.throws(() => fixture({ badPrefix: true }), /prefix mismatch/);
  const f = fixture(); assert.equal(f.hooks.size, 4); assert.equal(f.state.pins, 1);
  const run = (localRva, caller, result) => {
    const d = f.enter(0x5cbde0), l = f.enter(localRva), m = f.enter(0x1715bb0, [f.from, f.to], caller);
    f.leave(0x1715bb0, m, result); f.leave(localRva, l); f.leave(0x5cbde0, d);
    return f.events.findLast(e => e.event === 'final-move-leave');
  };
  let result = run(0x5c6500, 0x5c788d, 0x101);
  assert.equal(result.correlated, true); assert.equal(result.helperSuccessAL, true); assert.equal(result.resultLowByte, 1);
  assert.equal(result.sourceVirtualUtf8, 'save games/test-save.tmp'); assert.equal(result.destinationVirtualUtf8, 'save games/test-save.eu4');
  assert.equal(result.production_completed, false); assert.equal(result.absoluteSlotVerified, false);
  const request = f.events.find(e => e.event === 'save-dispatch-enter').request;
  assert.equal(request.name.text, 'test-save'); assert.equal(request.flags20to26.length, 7);
  result = run(0x5c7ac0, 0x5c88f4, 0x100); assert.equal(result.helperSuccessAL, false, 'use AL only');
  assert.equal(result.correlated, true); assert.equal(f.events.at(-1).reportedResult32, 0, 'native dispatcher 0 does not imply successful final move');
  const before = f.events.length, reads = f.state.pathReads;
  const backup = f.enter(0x1715bb0, [f.ptr(0), f.ptr(0)], 0x5c76b0); f.leave(0x1715bb0, backup, 1);
  assert.equal(f.events.length, before); assert.equal(f.state.pathReads, reads, 'nonfinal helper call reads no paths');
  const unbound = f.enter(0x1715bb0, [f.from, f.to], 0x5c788d); f.leave(0x1715bb0, unbound, 1);
  assert.equal(f.events.at(-1).correlated, false);
  const cloud = f.enter(0x5cbde0); f.leave(0x5cbde0, cloud, 4);
  assert.equal(f.events.at(-1).reportedResult32, 4); assert.ok(f.events.every(e => e.production_completed === false));
  f.set64(f.req.add(0x10), 999999); const corrupt = f.enter(0x5cbde0); f.leave(0x5cbde0, corrupt);
  assert.match(f.events.at(-2).request.name.error, /bounds/); f.set64(f.req.add(0x10), 9);
  const heap = f.ptr(0x240000000n), longName = 'long-save-slot-中文';
  const encoded = Array.from(Buffer.from(longName)); f.write(heap, [...encoded, 0]);
  f.set64(f.req, heap); f.set64(f.req.add(0x10), encoded.length); f.set64(f.req.add(0x18), 63);
  const heapRequest = f.enter(0x5cbde0); f.leave(0x5cbde0, heapRequest);
  assert.equal(f.events.at(-2).request.name.text, longName); assert.equal(f.events.at(-2).request.name.storage, 'heap');
  const dispatch = f.enter(0x5cbde0); f.state.tid = 8;
  const foreign = f.enter(0x5c6500), foreignMove = f.enter(0x1715bb0, [f.from, f.to], 0x5c788d);
  f.leave(0x1715bb0, foreignMove, 1); assert.equal(f.events.at(-1).correlated, false, 'different thread cannot inherit dispatcher');
  f.leave(0x5c6500, foreign); f.state.tid = 7; f.leave(0x5cbde0, dispatch);
  for (let i = 0; i < 70; ++i) run(0x5c6500, 0x5c788d, 1);
  assert.equal(f.events.filter(e => e.event === 'save-dispatch-enter').length, 32);
  assert.equal(f.events.filter(e => e.event === 'final-move-enter').length, 64);
  assert.equal(f.rpc.status().activeNativeInvocations, 0);
  const held = f.enter(0x5cbde0); let disposed = false;
  const disposal = f.rpc.dispose(); disposal.then(() => { disposed = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(disposed, false); assert.equal(f.state.pins, 1);
  f.leave(0x5cbde0, held); await disposal; assert.equal(f.hooks.size, 0); assert.equal(f.state.pins, 0);
  const retry = fixture(); retry.state.failDetach = true;
  await assert.rejects(retry.rpc.dispose(), /mock detach/); assert.equal(retry.state.pins, 1);
  retry.state.failDetach = false; await retry.rpc.dispose(); assert.equal(retry.state.pins, 0);
  const partial = fixture({ failAttach: 0x5c7ac0 }); await partial.rpc.dispose();
  assert.equal(partial.hooks.size, 0); assert.equal(partial.state.pins, 0); assert.equal(partial.rpc.status().installed, false);
  console.log('native_save_observer: correlation, bounded decoding/logging and lifecycle tests passed');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
