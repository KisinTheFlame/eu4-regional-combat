/* Read-only map-color ABI observer. Frida 17 / Windows x64.
 * Exact frozen unrestricted EXE SHA256:
 * 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e
 * Does not create missions, call native functions, switch modes, or write game data.
 */
'use strict';
const modules = Process.enumerateModules().filter(m => {
  const p = m.path.replace(/\\/g, '/').toLowerCase();
  return p.includes('/work/game-stage/') && p.endsWith('/eu4.exe');
});
if (Process.arch !== 'x64' || modules.length !== 1) throw Error('Ambiguous staged EXE');
const mod = modules[0];
const at = rva => mod.base.add(rva);
const hooks = [];
const frames = new Map();
const counts = { fill: 0, secondary: 0, renderer: 0, mode: 0 };
let stopped = false;
const emit = (event, value = {}) => send(Object.assign({ source: 'rc-range', event }, value));
const signatures = [
  [0x12fdcb0, '48 8b c4 89 50 10 55 53 56 57 41 54 41 55 41 56'],
  [0x12fd9b0, '48 89 5c 24 08 48 89 6c 24 18 56 57 41 54 41 56'],
  [0x10a8c30, '48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 48'],
  [0x821ff0, '48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 48']
];
for (const [rva, sig] of signatures) {
  const expected = sig.split(' ').map(x => parseInt(x, 16));
  const got = new Uint8Array(at(rva).readByteArray(expected.length));
  if (expected.some((b, i) => got[i] !== b)) throw Error('Prefix mismatch ' + rva.toString(16));
}
function provinceLayout() {
  const global = at(0x233fed8).readPointer();
  const first = global.add(0x6f0).readPointer();
  const end = global.add(0x6f8).readPointer();
  const bytes = Number(end.sub(first).toString());
  if (bytes < 0 || bytes % 0x2e10 !== 0 || bytes / 0x2e10 > 50000) throw Error('Province vector bounds');
  return { first, count: bytes / 0x2e10 };
}
hooks.push(Interceptor.attach(at(0x12fd9b0), {
  onEnter(args) {
    counts.fill++;
    this.tid = Process.getCurrentThreadId();
    try {
      const d = args[0];
      const data = d.readPointer();
      const dim0 = d.add(8).readS32(), dim1 = d.add(12).readS32();
      if (dim0 <= 0 || dim1 <= 0 || dim0 * dim1 > 10000000) throw Error('Color descriptor dimensions');
      const frame = { descriptor: d.toString(), data, dim0, dim1,
        mode: args[1].toInt32(), option: args[2].toInt32(), tid: this.tid };
      let stack = frames.get(this.tid);
      if (!stack) frames.set(this.tid, stack = []);
      stack.push(frame); this.pushed = true;
      if (counts.fill <= 12) emit('fill', Object.assign({}, frame, { data: data.toString() }));
    } catch (e) { emit('error', { where: 'fill-enter', message: String(e) }); }
  },
  onLeave() {
    if (this.pushed) { const s = frames.get(this.tid); s.pop(); if (!s.length) frames.delete(this.tid); }
  }
}));
hooks.push(Interceptor.attach(at(0x12fdcb0), {
  onEnter(args) {
    counts.secondary++;
    this.buffer = args[0]; this.option = args[1].toInt32();
    this.tid = Process.getCurrentThreadId();
    this.sample = counts.secondary <= 12;
  },
  onLeave() {
    if (!this.sample) return;
    try {
      const s = frames.get(this.tid), frame = s && s[s.length - 1];
      const layout = provinceLayout();
      const expected = frame ? frame.data.add(frame.dim0 * frame.dim1 * 4) : null;
      if (frame && layout.count > frame.dim0 * frame.dim1) throw Error('Province count exceeds layer');
      const samples = [];
      for (let i = 0; i < layout.count; i++) {
        const p = layout.first.add(i * 0x2e10), id = p.add(0x20).readS32();
        if (i < 6 || id === 149 || id === 151 || id === 4703) samples.push({
          index: i, provinceId: id, province: p.toString(),
          bytes: Array.from(new Uint8Array(this.buffer.add(i * 4).readByteArray(4)))
        });
      }
      emit('secondary', { tid: this.tid, option: this.option, buffer: this.buffer.toString(),
        parentFill: !!frame, matchesExpectedLayer: expected ? expected.equals(this.buffer) : null,
        descriptor: frame ? frame.descriptor : null, count: layout.count, samples });
    } catch (e) { emit('error', { where: 'secondary-leave', message: String(e) }); }
  }
}));
hooks.push(Interceptor.attach(at(0x10a8c30), {
  onEnter(args) {
    counts.renderer++;
    if (counts.renderer <= 12) emit('renderer', { tid: Process.getCurrentThreadId(),
      renderer: args[0].toString(), mode: args[1].toInt32(), option: args[2].toInt32() });
  }
}));
hooks.push(Interceptor.attach(at(0x821ff0), {
  onEnter(args) {
    counts.mode++;
    if (counts.mode <= 12) emit('mode-request', { tid: Process.getCurrentThreadId(),
      manager: args[0].toString(), mode: args[1].toInt32(), arg2: args[2].toUInt32() & 255,
      arg3: args[3].toUInt32() & 255 });
  }
}));
rpc.exports = {
  status() { return { stopped, counts, activeFillThreads: frames.size, module: mod.path, base: mod.base.toString() }; },
  resetlog() { Object.keys(counts).forEach(k => counts[k] = 0); },
  dispose() { if (!stopped) { stopped = true; hooks.forEach(h => h.detach()); } return { stopped, counts }; }
};
emit('ready', { module: mod.path, base: mod.base.toString(), readOnly: true });
