/* Passive current-player fog cache observer. Verify the approved EXE hash first.
 * No NativeFunction calls, memory writes, command dispatch, or console changes.
 * Hooks are instrumentation; run only in the isolated staged test process.
 */
'use strict';
const matches = Process.enumerateModules().filter(m => {
  const path = m.path.replace(/\\/g, '/').toLowerCase();
  return path.includes('/work/game-stage/') && path.endsWith('/eu4.exe');
});
if (Process.arch !== 'x64' || matches.length !== 1) throw Error('Ambiguous staged eu4.exe');
const mod = matches[0];
const at = n => mod.base.add(n);
const hooks = [];
const counts = { refresh: 0, setter: 0, tooltip: 0 };
let stopped = false;
let epoch = 0;
let lastCompleted = null;
let sampleIds = [149, 151, 4703];
const emit = (event, value = {}) => send(Object.assign({ source: 'rc-fow', event }, value));
for (const [rva, hex] of [
  [0x8275e0, '48 89 5c 24 08 55 56 57 41 54 41 55 41 56 41 57'],
  [0xa0b150, '48 89 5c 24 10 57 48 83 ec 20 4c 8b 41 28 0f b6'],
  [0xd47780, '48 8b c4 48 89 58 18 48 89 50 10 48 89 48 08 55']
]) {
  const bytes = hex.split(' ').map(x => parseInt(x, 16));
  const got = new Uint8Array(at(rva).readByteArray(bytes.length));
  if (bytes.some((x, i) => got[i] !== x)) throw Error('Prefix mismatch at ' + rva.toString(16));
}
function player() {
  const world = at(0x233fe78).readPointer();
  if (world.isNull()) throw Error('No loaded world');
  const offset = world.add(0x1e66).readU8() === 7 && world.add(0x1e6f).readU8() !== 0 ? 0x1e68 : 0x1e60;
  const tag = world.add(offset);
  return { world: world.toString(), tag: tag.readU64().toString(), index: tag.add(4).readS16(),
    validByte: tag.add(7).readU8(), typeByte: tag.add(6).readU8(),
    globalFogEnabled: world.add(0x23a6).readU8() !== 0 };
}
function province(p) {
  const flags958 = p.add(0x958).readU8(), flags959 = p.add(0x959).readU8();
  return { pointer: p.toString(), id: p.add(0x20).readS32(), flags958, flags959,
    fogHidden: (flags959 & 0x20) !== 0 && (flags958 & 2) !== 0,
    owner: p.add(0x468).readU64().toString(), controller: p.add(0x470).readU64().toString() };
}
function snapshot() {
  const active = player();
  const map = at(0x233fed8).readPointer();
  const first = map.add(0x6f0).readPointer(), end = map.add(0x6f8).readPointer();
  const bytes = Number(end.sub(first).toString());
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes % 0x2e10 !== 0 || bytes / 0x2e10 > 50000)
    throw Error('Province vector bounds');
  const count = bytes / 0x2e10;
  let hidden = 0;
  const samples = [];
  for (let i = 0; i < count; ++i) {
    const p = first.add(i * 0x2e10);
    if ((p.add(0x959).readU8() & 0x20) !== 0 && (p.add(0x958).readU8() & 2) !== 0) ++hidden;
    if (sampleIds.includes(p.add(0x20).readS32())) samples.push(province(p));
  }
  const stable = player();
  return { active, count, hidden, samples, stableWorldAndTag: active.world === stable.world && active.tag === stable.tag,
    lastCompleted, matchesLastCompleted: !!lastCompleted && active.world === lastCompleted.world && active.tag === lastCompleted.tag };
}
hooks.push(Interceptor.attach(at(0x8275e0), {
  onEnter() {
    counts.refresh++;
    this.sample = counts.refresh <= 8;
    this.tid = Process.getCurrentThreadId();
    try { this.active = player(); } catch (e) { emit('error', { where: 'refresh-enter', error: String(e) }); }
  },
  onLeave() {
    try {
      const after = player();
      if (this.active && after.world === this.active.world && after.tag === this.active.tag) {
        lastCompleted = { world: after.world, tag: after.tag, epoch: ++epoch, tid: this.tid };
      } else { lastCompleted = null; }
      if (this.sample) emit('refresh-complete', { tid: this.tid, snapshot: snapshot() });
    } catch (e) { lastCompleted = null; emit('error', { where: 'refresh-leave', error: String(e) }); }
  }
}));
hooks.push(Interceptor.attach(at(0xa0b150), {
  onEnter(args) {
    counts.setter++;
    this.sample = counts.setter <= 32;
    if (!this.sample) return;
    try {
      this.p = args[0]; this.before = province(this.p); this.hidden = args[1].toUInt32() & 255;
      this.caller = this.returnAddress.sub(mod.base).toString();
    } catch (e) { this.sample = false; emit('error', { where: 'setter-enter', error: String(e) }); }
  },
  onLeave() {
    if (!this.sample) return;
    try { emit('fog-set', { tid: Process.getCurrentThreadId(), callerRva: this.caller,
      requestedHidden: this.hidden, before: this.before, after: province(this.p), active: player() }); }
    catch (e) { emit('error', { where: 'setter-leave', error: String(e) }); }
  }
}));
hooks.push(Interceptor.attach(at(0xd47780), {
  onEnter(args) {
    counts.tooltip++;
    if (counts.tooltip > 12) return;
    try {
      const army = args[0];
      emit('unit-tooltip', { tid: Process.getCurrentThreadId(), army: army.toString(),
        id: army.add(0x20).readU64().toString(), province: province(army.add(0xe8).readPointer()), active: player() });
    } catch (e) { emit('error', { where: 'tooltip', error: String(e) }); }
  }
}));
rpc.exports = {
  status() { return { stopped, counts, epoch, lastCompleted, module: mod.path, base: mod.base.toString() }; },
  snapshot() { return snapshot(); },
  samples(ids) {
    if (!Array.isArray(ids) || ids.length > 32 || ids.some(x => !Number.isInteger(x) || x < 0 || x > 1000000))
      throw Error('Expected at most 32 nonnegative province IDs');
    sampleIds = ids.slice(); return sampleIds;
  },
  resetlog() { Object.keys(counts).forEach(k => counts[k] = 0); },
  dispose() { if (!stopped) { stopped = true; hooks.forEach(h => h.detach()); } return { stopped, counts }; }
};
emit('ready', { module: mod.path, base: mod.base.toString(), readOnly: true });
