'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_targets_probe.js'), 'utf8');
function fixture() {
  const memory = new Map(), hooks = new Map(), replacements = new Map();
  const state = { pins: 0, originals: 0, helperCalls: [], events: [], failDetach: false, flushes: 0, tid: 7 };
  const value = x => x instanceof U64 ? x.n : BigInt(x);
  class U64 {
    constructor(x) { this.n = value(x); }
    toString(radix = 10) { return this.n.toString(radix); }
    compare(x) { const n = value(x); return this.n < n ? -1 : this.n > n ? 1 : 0; }
  }
  class Pointer extends U64 {
    add(x) { return new Pointer(this.n + value(x)); }
    sub(x) { return new Pointer(this.n - value(x)); }
    toString() { return '0x' + this.n.toString(16); }
    equals(x) { return this.compare(x) === 0; }
    isNull() { return this.n === 0n; }
    readPointer() { return new Pointer(memory.get(this.n) ?? 0n); }
    readU64() { return new U64(memory.get(this.n) ?? 0n); }
    readS32() { return Number(memory.get(this.n) ?? 0n); }
    readS16() { return this.readS32(); }
    readU8() { return this.readS32(); }
    readByteArray() { return Uint8Array.from(prefixes.get(Number(this.n - base.n)).split(' ').map(b => parseInt(b, 16))).buffer; }
  }
  const ptr = x => new Pointer(x), set = (p, x) => memory.set(value(p), value(x));
  const base = ptr(0x140000000n), world = ptr(0x200000000n), manager = ptr(0x210000000n), army = ptr(0x220000000n);
  const prefixes = new Map([
    [0x8137c0, '48 8b c4 88 50 10 55 53 56 57 41 54 41 55 41 56'],
    [0x8275e0, '48 89 5c 24 08 55 56 57 41 54 41 55 41 56 41 57'],
    [0x758430, '48 8b c4 55 53 56 57 41 54 41 55 41 56 41 57 48'],
    [0x5cdc60, '48 89 5c 24 18 55 56 57 48 8b ec 48 81 ec 80 00'],
    [0xa0b150, '48 89 5c 24 10 57 48 83 ec 20 4c 8b 41 28 0f b6']
  ]);
  set(base.add(0x233fe78), world); set(world.add(0x1e00), manager); set(manager, base.add(0x1cb8460));
  set(world.add(0x1e60), 0x010000b900534143n); set(world.add(0x1e64), 185); set(world.add(0x1e67), 1);
  set(world.add(0x1dd0), 123); set(army, base.add(0x1c42540)); set(army.add(0x20), 0x19d300000036n);
  const rpc = {};
  const context = vm.createContext({ ptr, uint64: x => new U64(x), Uint8Array, Date, Promise,
    setImmediate, setTimeout, clearTimeout, rpc, send: event => state.events.push(event),
    Process: { arch: 'x64', id: 99, getCurrentThreadId: () => state.tid,
      enumerateModules: () => [{ base, size: 0x3000000, path: 'C:\\fixture\\work\\game-stage\\eu4.exe' }],
      findRangeByAddress: p => ({ base: ptr(p.n & ~0xfffffn), size: 0x100000, protection: 'rw-' }) },
    Script: { pin() { ++state.pins; }, unpin() { --state.pins; assert.ok(state.pins >= 0); } },
    NativeCallback: function(callback, ret, args, abi) {
      assert.equal(ret, 'void'); assert.deepEqual(Array.from(args), ['pointer', 'uint8']); assert.equal(abi, 'win64'); return callback;
    },
    NativeFunction: function(address, ret, args, options) {
      assert.equal(address.n, base.n + 0x8137c0n); assert.equal(ret, 'void');
      assert.deepEqual(Array.from(args), ['pointer', 'uint8']); assert.equal(options.exceptions, 'propagate');
      return (arg, flag) => { assert.ok(arg.equals(manager)); assert.equal(flag, 1); ++state.originals; if (state.originalBehavior) state.originalBehavior(); };
    },
    Interceptor: {
      attach(address, handler) { const rva = Number(address.n - base.n); hooks.set(rva, handler); return {
        detach() { if (state.failDetach) throw Error('mock detach failure'); hooks.delete(rva); }
      }; },
      replace(address, fn) { replacements.set(Number(address.n - base.n), fn); },
      revert(address) { replacements.delete(Number(address.n - base.n)); },
      flush() { ++state.flushes; }
    },
    createTargetReader: () => ({ read(input) {
      assert.ok(state.originals > 0, 'original manager runs before helper');
      assert.equal(input.uiThreadId, 7); state.helperCalls.push(input);
      const fresh = input.fow.fresh === true && input.getFowState().fresh === true;
      return { targets_complete: fresh, orders_permitted: false, enemies: [], provinces: [] };
    } })
  });
  vm.runInContext(source, context);
  function enter(rva) { const c = {}; hooks.get(rva).onEnter.call(c, []); return c; }
  function leave(rva, c) { hooks.get(rva).onLeave.call(c); }
  function refresh() { const c = enter(0x8275e0); const s = enter(0xa0b150); leave(0xa0b150, s); leave(0x8275e0, c); }
  const request = { army: army.toString(), armyId: '0x19d300000036', world: world.toString() };
  return { rpc: rpc.exports, state, hooks, replacements, set, world, request, enter, leave, refresh,
    frame: () => replacements.get(0x8137c0)(manager, 1) };
}
async function main() {
  const f = fixture();
  assert.equal(f.state.pins, 1); assert.equal(f.hooks.size, 4);
  assert.equal(f.rpc.status().fow.fresh, false);
  let pending = f.rpc.snapshot(f.request); assert.equal(f.state.helperCalls.length, 0);
  f.frame(); assert.equal((await pending).targets_complete, false);
  f.refresh(); assert.equal(f.rpc.status().fow.fresh, true);
  pending = f.rpc.snapshot(f.request); f.frame(); assert.equal((await pending).targets_complete, true);
  const setter = f.enter(0xa0b150); f.leave(0xa0b150, setter);
  assert.equal(f.rpc.status().fow.fresh, false, 'standalone setter invalidates');
  f.refresh(); f.set(f.world.add(0x23a6), 1);
  assert.equal(f.rpc.status().fow.fresh, false, 'FOW mode change invalidates');
  const concurrent = f.enter(0x8275e0); f.state.tid = 8;
  const foreignSetter = f.enter(0xa0b150); f.leave(0xa0b150, foreignSetter); f.state.tid = 7;
  f.leave(0x8275e0, concurrent); assert.equal(f.rpc.status().fow.fresh, false, 'foreign-thread setter is not part of the active refresh');
  f.refresh(); const daily = f.enter(0x758430); f.set(f.world.add(0x1e10), 1);
  pending = f.rpc.snapshot(f.request); f.frame(); assert.equal(f.rpc.status().pending, 1);
  f.set(f.world.add(0x1e10), 0); f.leave(0x758430, daily); f.frame();
  assert.equal((await pending).targets_complete, false, 'day entry cannot preserve previous refresh');
  f.refresh(); const session = f.rpc.status().sessionId;
  pending = f.rpc.snapshot(f.request); const rejectedOnLoad = assert.rejects(pending, /Session changed/);
  const load = f.enter(0x5cdc60); await rejectedOnLoad;
  assert.notEqual(f.rpc.status().sessionId, session);
  f.refresh(); assert.equal(f.rpc.status().fow.fresh, false, 'refresh inside incomplete load is not certified');
  f.leave(0x5cdc60, load); assert.equal(f.rpc.status().fow.fresh, false);
  f.refresh(); pending = f.rpc.snapshot({ ...f.request, armyId: '0x123' });
  const rejectedArmy = assert.rejects(pending, /army reference/); f.frame(); await rejectedArmy;
  await assert.rejects(f.rpc.snapshot({ ...f.request, army: '123' }), /hexadecimal/);
  // Disposal waits for an active native invocation and rejects queued work.
  const held = f.enter(0x8275e0);
  const disposal = f.rpc.dispose(); let disposed = false; disposal.then(() => { disposed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(disposed, false); assert.equal(f.state.pins, 1); assert.equal(f.replacements.size, 1);
  f.leave(0x8275e0, held); const result = await disposal;
  assert.equal(result.stopped, true); assert.equal(f.state.pins, 0); assert.equal(f.hooks.size, 0); assert.equal(f.replacements.size, 0);
  assert.equal(f.rpc.status().stopped, true); await assert.rejects(f.rpc.snapshot(f.request), /stopping/);
  // A cleanup failure must keep the script pinned and allow explicit retry.
  const g = fixture(); g.state.failDetach = true;
  await assert.rejects(g.rpc.dispose(), /remains pinned/); assert.equal(g.state.pins, 1); assert.equal(g.rpc.status().stopped, false);
  g.state.failDetach = false; assert.equal((await g.rpc.dispose()).stopped, true); assert.equal(g.state.pins, 0);
  const h = fixture(); let originalDisposal;
  h.state.originalBehavior = () => { originalDisposal = h.rpc.dispose(); assert.equal(h.state.pins, 1); };
  h.frame(); assert.equal((await originalDisposal).stopped, true); assert.equal(h.state.pins, 0);
  const k = fixture(); let nested = false;
  k.state.originalBehavior = () => { if (!nested) { nested = true; k.frame(); } };
  const nestedResult = k.rpc.snapshot(k.request); k.frame(); await nestedResult;
  assert.equal(k.state.originals, 2); assert.equal(k.state.helperCalls.length, 1);
  await k.rpc.dispose();
  console.log('native_targets_probe: FOW lifecycle, queued UI read, reference checks and strict cleanup passed');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
