'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_save_events.js'), 'utf8');
function fixture({ badPrefix = false, sinkThrows = false } = {}) {
  const memory = new Map(), hooks = new Map(), events = [];
  const state = { pins: 0, tid: 7, failDetach: false, unreadable: false };
  class Pointer {
    constructor(x) { this.n = x instanceof Pointer ? x.n : BigInt(x); }
    add(x) { return new Pointer(this.n + BigInt(x)); }
    compare(x) { return this.n === x.n ? 0 : this.n < x.n ? -1 : 1; }
    equals(x) { return this.n === x.n; }
    isNull() { return this.n === 0n; }
    toString() { return '0x' + this.n.toString(16); }
    readU8() { return Number(memory.get(this.n) || 0n); }
    readS32() { return this.readU8(); }
    readPointer() { return new Pointer(memory.get(this.n) || 0n); }
    readByteArray() {
      const prefix = '48 89 5c 24 18 55 56 57 48 8b ec 48 81 ec 80 00'.split(' ').map(x => parseInt(x, 16));
      if (badPrefix) prefix[0] = 0;
      return Uint8Array.from(prefix).buffer;
    }
  }
  const ptr = x => new Pointer(x), set = (p, x) => memory.set(p.n, x instanceof Pointer ? x.n : BigInt(x));
  const base = ptr(0x140000000n), world = ptr(0x200000000n), success = ptr(0x210000000n);
  set(base.add(0x233fe78), world); set(world.add(0x1dd0), 123); set(success, 1);
  const context = vm.createContext({ ptr, Uint8Array, Promise, setImmediate,
    Process: { arch: 'x64', getCurrentThreadId: () => state.tid,
      findRangeByAddress: p => state.unreadable ? null : { base: p, size: 0x1000, protection: 'rw-' } },
    Script: { pin() { ++state.pins; }, unpin() { assert.ok(state.pins > 0); --state.pins; } },
    Interceptor: {
      attach(address, handler) {
        assert.equal(address.n, base.n + 0x5cdc60n); hooks.set('load', handler);
        return { detach() { if (state.failDetach) throw Error('mock detach'); hooks.delete('load'); } };
      }, flush() {}
    }
  });
  vm.runInContext(source, context);
  const observer = context.createNativeSaveEvents(base, { sessionPrefix: 'host-unique-1', emit(event) {
    if (sinkThrows) throw Error('sink failed'); events.push(event);
  } });
  function enter(successPtr = success, worldPtr = world) {
    const invocation = {}; hooks.get('load').onEnter.call(invocation, [ptr(1), successPtr, worldPtr, ptr(2)]);
    return invocation;
  }
  function leave(invocation, ret = success) { hooks.get('load').onLeave.call(invocation, ret); }
  return { observer, state, hooks, events, base, world, success, ptr, set, enter, leave };
}
async function main() {
  assert.throws(() => fixture({ badPrefix: true }), /prefix mismatch/);
  const f = fixture(); assert.equal(f.hooks.size, 0, 'factory does not install');
  f.observer.start(); f.observer.start(); assert.equal(f.hooks.size, 1); assert.equal(f.state.pins, 1);
  let load = f.enter(); assert.equal(f.events[0].event, 'session-load-start');
  f.leave(load); assert.equal(f.events[1].event, 'session-load-success');
  assert.equal(f.events[1].restore_ready, false); assert.equal(f.events[1].save_path, null);
  assert.equal(f.events[1].loaded_content_sha256, null); assert.equal(f.events[1].orders_permitted, false);
  const oldSession = f.events[1].session_id;
  load = f.enter(); f.leave(load); assert.notEqual(f.events.at(-1).session_id, oldSession, 'same world/day reload rotates');
  for (const [setup, cleanup] of [
    [() => f.set(f.success, 0), () => f.set(f.success, 1)],
    [() => f.set(f.success, 2), () => f.set(f.success, 1)],
    [() => f.set(f.base.add(0x233fe78), f.ptr(0xdead)), () => f.set(f.base.add(0x233fe78), f.world)],
    [() => f.set(f.world.add(0x1e10), 1), () => f.set(f.world.add(0x1e10), 0)],
    [() => { f.state.tid = 8; }, () => { f.state.tid = 7; }],
    [() => { f.state.unreadable = true; }, () => { f.state.unreadable = false; }]
  ]) {
    load = f.enter(); setup(); f.leave(load); assert.equal(f.events.at(-1).event, 'session-load-failed'); cleanup();
  }
  load = f.enter(); f.leave(load, f.ptr(0x123)); assert.match(f.events.at(-1).reason, /different success pointer/);
  load = f.enter(f.ptr(0)); f.leave(load, f.ptr(0)); assert.match(f.events.at(-1).reason, /Null load memory/);
  const outer = f.enter(), inner = f.enter(); f.leave(inner); f.leave(outer);
  assert.equal(f.events.at(-1).event, 'session-load-failed'); assert.equal(f.events.at(-2).event, 'session-load-failed');
  assert.equal(f.observer.status().completed_loads, 2);
  assert.equal(f.observer.status().capabilities.verified_local_save_completed, false);
  assert.ok(f.events.every(e => e.event !== 'verified-local-save-completed'));
  load = f.enter(); const eventCount = f.events.length;
  const disposing = f.observer.dispose(); let disposed = false; disposing.then(() => { disposed = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(disposed, false); assert.equal(f.state.pins, 1);
  f.leave(load); await disposing; assert.equal(f.events.length, eventCount, 'no success during disposal');
  assert.equal(f.hooks.size, 0); assert.equal(f.state.pins, 0);
  await f.observer.dispose(); assert.throws(() => f.observer.start(), /stopping or stopped/);
  const retry = fixture(); retry.observer.start(); retry.state.failDetach = true;
  await assert.rejects(retry.observer.dispose(), /mock detach/); assert.equal(retry.state.pins, 1);
  retry.state.failDetach = false; await retry.observer.dispose(); assert.equal(retry.state.pins, 0);
  const unstarted = fixture(); await unstarted.observer.dispose(); assert.equal(unstarted.state.pins, 0);
  const sink = fixture({ sinkThrows: true }); sink.observer.start(); sink.leave(sink.enter());
  assert.match(sink.observer.status().last_error, /Event sink/); await sink.observer.dispose();
  console.log('native_save_events: passive load/session lifecycle checks passed (save completion intentionally unavailable)');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
