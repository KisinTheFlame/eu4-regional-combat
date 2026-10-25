/* Passive staged-game scheduler observer. No NativeFunction, replacement, memory
 * writes, game calls, or process attach. Host must verify baseline SHA256:
 * 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e.
 * Use on paused/unpaused isolated test world, close army panel, advance a few days.
 * RPC status()/dispose(). All log caps apply per script lifetime.
 */
'use strict';
const matches = Process.enumerateModules().filter(m => {
  const path = m.path.replace(/\\/g, '/').toLowerCase();
  return path.includes('/work/game-stage/') && path.endsWith('/eu4.exe');
});
if (Process.arch !== 'x64' || matches.length !== 1) throw Error('Expected one staged x64 EU4 module');
const mod = matches[0], at = rva => mod.base.add(rva), hooks = [];
const expected = [
  [0x8137c0, '48 8b c4 88 50 10 55 53 56 57 41 54 41 55 41 56'],
  [0xb79520, '48 8b c4 48 89 58 08 48 89 68 18 48 89 70 20 57'],
  [0x758430, '48 8b c4 55 53 56 57 41 54 41 55 41 56 41 57'],
  [0xd3e110, '48 89 5c 24 18 55 56 57 41 54 41 55 41 56 41 57'],
  [0xd3c560, '48 89 5c 24 10 57 48 83 ec 30 48 8b f9 48 8b 89'],
  [0x7e01b0, '40 53 48 83 ec 20 80 79 48 00 48 8b d9 74 0e'],
  [0xd5cf10, '48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 57'],
  [0xd5d680, '48 89 5c 24 08 48 89 74 24 10 48 89 7c 24 20 55'],
  [0xd50340, '48 89 5c 24 20 44 88 44 24 18 48 89 54 24 10 55'],
  [0x21eb30, '40 53 55 56 57 41 54 41 56 41 57 48 83 ec 30']
];
for (const [rva, hex] of expected) {
  const want = hex.split(' ').map(x => parseInt(x, 16));
  const got = new Uint8Array(at(rva).readByteArray(want.length));
  if (want.some((b, i) => got[i] !== b)) throw Error('Prefix mismatch at ' + rva.toString(16));
}
let disposed = false, serial = 0;
const counts = {}, emitted = {}, threadCounts = {}, unitDayCounts = {}, frameStates = {}, frameStacks = {};
const emit = (event, data = {}) => send(Object.assign({ source: 'rc-scheduler-observer', event }, data));
function hit(name, tid) {
  counts[name] = (counts[name] || 0) + 1;
  const key = name + ':' + tid; threadCounts[key] = (threadCounts[key] || 0) + 1;
}
function admit(name, max) {
  if ((emitted[name] || 0) >= max) return false;
  emitted[name] = (emitted[name] || 0) + 1;
  return true;
}
function rva(pointer) {
  return pointer.compare(mod.base) >= 0 && pointer.compare(mod.base.add(mod.size)) < 0
    ? pointer.sub(mod.base).toString() : pointer.toString();
}
function safe(fn) { try { return fn(); } catch (e) { return { error: String(e) }; } }
function army(p) {
  if (p.isNull()) return null;
  return safe(() => ({ pointer: p.toString(), vtable: rva(p.readPointer()),
    id20: p.add(0x20).readU32(), id24: p.add(0x24).readU32(),
    battle: p.add(0xc0).readPointer().toString(), secondaryCombat: p.add(0xc8).readPointer().toString(),
    current: p.add(0xe8).readPointer().toString(), pathCount: p.add(0x110).readS32(),
    movementLocked: p.add(0x202).readU8(), retreat203: p.add(0x203).readU8(),
    shattered204: p.add(0x204).readU8(), flag205: p.add(0x205).readU8() }));
}
function state() {
  return safe(() => {
    const world = at(0x233fe78).readPointer();
    if (world.isNull()) return { world: null };
    const manager = world.add(0x1e00).readPointer();
    const out = { world: world.toString(), day: world.add(0x1dd0).readS32(),
      absoluteDay: world.add(0x1df0).readS32(), dailyUpdating: world.add(0x1e10).readU8(), manager: manager.toString() };
    if (manager.isNull() || !manager.readPointer().equals(at(0x1cb8460))) return out;
    const pause = manager.add(0x418).readPointer();
    if (pause.isNull()) return out;
    const owner = pause.add(0x50).readPointer();
    const begin = pause.readPointer(), end = pause.add(8).readPointer();
    const bytes = Number(end.sub(begin).toString());
    out.pause = { pointer: pause.toString(), owner: owner.toString(), force48: pause.add(0x48).readU8(),
      requestBytes: bytes, manager19f1: manager.add(0x19f1).readU8() };
    // Full static equivalent of 7E01B0 for the observed manager type. Unknown
    // layouts return no guessed paused value. This does not invoke any function.
    if (!owner.equals(manager) || bytes < 0 || bytes > 1048576 || bytes % 8 !== 0) return out;
    let bypass = false;
    if (out.pause.manager19f1 !== 0) {
      const network = manager.add(0x330).readPointer().add(0x370).readPointer();
      const b54 = network.add(0x54).readU8(), b55 = network.add(0x55).readU8();
      out.pause.network54 = b54; out.pause.network55 = b55;
      if (b54 === 0 && b55 === 0) bypass = true;
      else {
        const local = network.add(0x8c).readS32();
        let node = world.add(0xa50).readPointer(), seen = new Set();
        while (!node.isNull()) {
          const key = node.toString();
          if (seen.has(key) || seen.size >= 512) return out;
          seen.add(key);
          if (node.add(0x18).readS32() !== local) { bypass = true; break; }
          node = node.add(0x60).readPointer();
        }
      }
    }
    out.pausedFromStaticFormula = out.pause.force48 !== 0 || (!bypass && bytes !== 0);
    return out;
  });
}
function stack(context) {
  return safe(() => Thread.backtrace(context, Backtracer.ACCURATE).slice(0, 6).map(rva));
}
function paired(name, address, cap, details) {
  hooks.push(Interceptor.attach(at(address), {
    onEnter(args) {
      this.tid = Process.getCurrentThreadId(); hit(name, this.tid);
      this.log = admit(name, cap);
      if (!this.log) return;
      this.id = ++serial; this.before = state();
      this.details = details ? safe(() => details(args)) : {};
      emit(name + '-enter', { id: this.id, tid: this.tid, caller: rva(this.returnAddress),
        insideManagerFrame: (frameStacks[this.tid] || 0) > 0, state: this.before,
        details: this.details, stack: stack(this.context) });
    },
    onLeave(retval) {
      if (!this.log) return;
      emit(name + '-leave', { id: this.id, tid: this.tid, state: state() });
    }
  }));
}
hooks.push(Interceptor.attach(at(0x8137c0), {
  onEnter(args) {
    this.tid = Process.getCurrentThreadId(); hit('manager-frame', this.tid);
    frameStacks[this.tid] = (frameStacks[this.tid] || 0) + 1;
    const before = state(), key = JSON.stringify([before.world, before.day, before.pausedFromStaticFormula]);
    const previous = frameStates[this.tid];
    this.log = (counts['manager-frame'] <= 4 || previous !== key) && admit('manager-frame', 32);
    frameStates[this.tid] = key;
    if (!this.log) return;
    this.id = ++serial;
    emit('manager-frame-enter', { id: this.id, tid: this.tid, caller: rva(this.returnAddress),
      managerArgument: args[0].toString(), byteArgument: args[1].toUInt32() & 255, state: before });
  },
  onLeave() {
    frameStacks[this.tid] = Math.max(0, (frameStacks[this.tid] || 1) - 1);
    if (this.log) emit('manager-frame-leave', { id: this.id, tid: this.tid, state: state() });
  }
}));
paired('daily-command', 0xb79520, 12, args => ({ command: args[0].toString() }));
paired('world-daily', 0x758430, 12, args => ({ worldArgument: args[0].toString() }));
for (const [name, address] of [['unit-daily', 0xd3e110], ['mission-dispatch', 0xd3c560]]) {
  hooks.push(Interceptor.attach(at(address), {
    onEnter(args) {
      this.tid = Process.getCurrentThreadId(); hit(name, this.tid);
      const before = state(), key = name + ':' + before.world + ':' + before.day;
      unitDayCounts[key] = (unitDayCounts[key] || 0) + 1;
      this.log = unitDayCounts[key] <= 3 && admit(name, 24);
      if (!this.log) return;
      this.pointer = args[0]; this.id = ++serial;
      emit(name + '-enter', { id: this.id, tid: this.tid, state: before, army: army(this.pointer),
        caller: rva(this.returnAddress), stack: stack(this.context) });
    },
    onLeave() {
      if (this.log) emit(name + '-leave', { id: this.id, tid: this.tid, state: state(), army: army(this.pointer) });
    }
  }));
}
hooks.push(Interceptor.attach(at(0x7e01b0), {
  onEnter(args) { this.pointer = args[0]; this.tid = Process.getCurrentThreadId(); hit('pause-predicate', this.tid); },
  onLeave(retval) {
    const paused = (retval.toUInt32() & 255) !== 0;
    const key = this.pointer.toString() + ':' + paused;
    if (!frameStates['pause:' + key] && admit('pause-predicate', 12)) {
      frameStates['pause:' + key] = true;
      emit('pause-predicate-return', { tid: this.tid, pointer: this.pointer.toString(), paused, state: state() });
    }
  }
}));
paired('movement-command-execute', 0xd5cf10, 12, args => ({ command: args[0].toString(),
  cachedArmy: args[0].add(0x50).readPointer().toString(), reference58: args[0].add(0x58).readU64().toString() }));
paired('move-builder', 0xd5d680, 12, args => ({ army: army(args[0]), destination: args[1].toInt32(),
  replaceExisting: args[2].toUInt32() & 255, alternatePolicy: args[3].toUInt32() & 255 }));
paired('path-submit', 0xd50340, 12, args => ({ army: army(args[0]), inputCount: args[1].add(0x10).readS32(),
  replaceExisting: args[2].toUInt32() & 255, fourthFlag: args[3].toUInt32() & 255 }));
paired('side-retreat', 0x21eb30, 8, args => {
  const members = []; let node = args[0].add(0xe8).readPointer();
  const seen = new Set();
  while (!node.isNull() && members.length < 16 && !seen.has(node.toString())) {
    seen.add(node.toString()); members.push(army(node.readPointer())); node = node.add(0x10).readPointer();
  }
  return { side: args[0].toString(), members, truncated: !node.isNull(),
    warning: 'Generic side retreat/removal; not yet a verified defeat-only event.' };
});
rpc.exports = {
  status() { return { stopped: disposed, disposed, counts, emitted, threadCounts, state: state() }; },
  dispose() {
    if (!disposed) { disposed = true; while (hooks.length) hooks.pop().detach(); }
    emit('disposed', { counts, emitted, threadCounts });
    return { stopped: disposed, disposed, counts, emitted, threadCounts };
  }
};
emit('ready', { module: mod.path, base: mod.base.toString(), hooks: hooks.length, state: state(),
  note: 'Passive only. Close army panel, run a few days, then pause; use status/dispose.' });
