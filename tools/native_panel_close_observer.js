/* Passive staged single-army panel close observer. No NativeFunction, native
 * call, replacement, game-data write, or process attach. Host validates SHA256
 * 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e.
 * Select one army, close the outer panel, leave closed 3 seconds, reopen.
 * Dispose other preview/update replacements first. RPC status()/dispose().
 */
'use strict';
const matches = Process.enumerateModules().filter(m => {
  const p = m.path.replace(/\\/g, '/').toLowerCase();
  return p.includes('/work/game-stage/') && p.endsWith('/eu4.exe');
});
if (Process.arch !== 'x64' || matches.length !== 1) throw Error('Expected staged x64 EU4');
const mod = matches[0], at = rva => mod.base.add(rva), hooks = [], panels = new Map(), dynamic = new Map();
const expected = [
  [0x8137c0, '48 8b c4 88 50 10 55 53 56 57 41 54 41 55 41 56'],
  [0x1450660, '48 89 5c 24 08 88 54 24 10 55 56 57 41 54 41 55'],
  [0x144f560, '48 89 5c 24 08 48 89 74 24 10 48 89 7c 24 18 41'],
  [0x1450580, '40 53 48 83 ec 40 48 8b d9 48 8b 05 e8 f8 ee 00']
];
for (const [rva, hex] of expected) {
  const want = hex.split(' ').map(x => parseInt(x, 16)), got = new Uint8Array(at(rva).readByteArray(want.length));
  if (want.some((b, i) => b !== got[i])) throw Error('Prefix mismatch ' + rva.toString(16));
}
let stopped = false, serial = 0, logs = 0, uiThread = null;
const counts = { managerFrames: 0, panelUpdates: 0, virtualCalls: 0, changes: 0 };
function emit(event, data = {}) {
  if (logs >= 240 && event !== 'disposed') return;
  logs++; send(Object.assign({source: 'rc-panel-close-observer', event, serial: ++serial}, data));
}
function rva(p) { return p.compare(mod.base) >= 0 && p.compare(mod.base.add(mod.size)) < 0 ? p.sub(mod.base).toString() : p.toString(); }
function safe(fn) { try { return fn(); } catch (e) { return {error: String(e)}; } }
function state(owner) {
  if (!owner.panel.readPointer().equals(at(0x1d87088))) throw Error('Panel vtable changed');
  const root = owner.panel.add(0x38).readPointer();
  if (!root.equals(owner.root)) throw Error('Root changed');
  const army = owner.panel.add(0x40).readPointer();
  return { panel: owner.panel.toString(), root: root.toString(),
    rootVtable: rva(root.readPointer()), rootInterfaceVtable: rva(root.add(0x30).readPointer()),
    // +F5 is the secondary GUI interface +C5; native child-window code tests
    // this byte for visibility. Its outer single-unit behavior is under test.
    rootF5: root.add(0xf5).readU8(), rootC5Candidate: root.add(0xc5).readU8(),
    army: army.toString(), armyId: army.isNull() ? null : safe(() => army.add(0x20).readU64().toString(16)),
    panelUpdates: owner.updates };
}
function sample(owner, cause, force = false) {
  const snapshot = safe(() => state(owner));
  const key = JSON.stringify({...snapshot, panelUpdates: undefined});
  if (force || key !== owner.previous) {
    if (key !== owner.previous) counts.changes++;
    owner.previous = key;
    emit('panel-state', {cause, tid: Process.getCurrentThreadId(), snapshot});
  }
}
function watchVirtual(target, label) {
  const key = target.toString();
  if (dynamic.has(key)) { dynamic.get(key).labels.add(label); return; }
  const region = Process.findRangeByAddress(target);
  if (target.compare(mod.base) < 0 || target.compare(mod.base.add(mod.size)) >= 0 ||
      !region || !region.protection.includes('x')) throw Error('Virtual target outside staged executable');
  const info = {labels: new Set([label])}; dynamic.set(key, info);
  emit('virtual-target', {label, target: rva(target),
    prefix: Array.from(new Uint8Array(target.readByteArray(24))).map(b => b.toString(16).padStart(2, '0')).join(' '),
    status: 'Observed vtable target; semantic/ABI validation pending'});
  hooks.push(Interceptor.attach(target, {
    onEnter(args) {
      this.owner = Array.from(panels.values()).find(p => args[0].equals(p.root.add(0x30)) || args[0].equals(p.root));
      if (!this.owner) return;
      counts.virtualCalls++;
      this.call = ++serial;
      emit('visibility-enter', {call: this.call, labels: Array.from(info.labels), target: rva(target),
        receiver: args[0].toString(), rootAdjustment: args[0].sub(this.owner.root).toString(),
        tid: Process.getCurrentThreadId(), caller: rva(this.returnAddress), snapshot: safe(() => state(this.owner)),
        stack: safe(() => Thread.backtrace(this.context, Backtracer.ACCURATE).slice(0, 16).map(rva))});
    },
    onLeave() {
      if (!this.owner) return;
      emit('visibility-leave', {call: this.call, target: rva(target), tid: Process.getCurrentThreadId(), snapshot: safe(() => state(this.owner))});
    }
  }));
}
function discover(panel) {
  if (panels.has(panel.toString())) return panels.get(panel.toString());
  if (!panel.readPointer().equals(at(0x1d87088))) throw Error('Unexpected army panel');
  const root = panel.add(0x38).readPointer(); if (root.isNull()) return null;
  const owner = {panel, root, updates: 0, previous: null};
  panels.set(panel.toString(), owner);
  // Registration 144FB00 explicitly calls root+30 virtual +90 to hide the
  // whole GUI window; +88 is the paired show slot of that same interface.
  const table = root.add(0x30).readPointer();
  for (const [slot, label] of [[0x88, 'root-interface-show'], [0x90, 'root-interface-hide']]) {
    watchVirtual(table.add(slot).readPointer(), label);
  }
  sample(owner, 'discovered', true); return owner;
}
hooks.push(Interceptor.attach(at(0x1450660), {
  onEnter(args) {
    counts.panelUpdates++;
    try { this.owner = discover(args[0]); if (this.owner) this.owner.updates++; }
    catch (e) { emit('error', {where: 'discover', message: String(e)}); }
  },
  onLeave() { if (this.owner) sample(this.owner, 'panel-update'); }
}));
hooks.push(Interceptor.attach(at(0x8137c0), {
  onEnter(args) {
    this.valid = false;
    try {
      const world = at(0x233fe78).readPointer(), manager = world.add(0x1e00).readPointer();
      if (!args[0].equals(manager) || !manager.readPointer().equals(at(0x1cb8460))) return;
      this.valid = true; uiThread = Process.getCurrentThreadId(); counts.managerFrames++;
    } catch (_) {}
  },
  onLeave() {
    if (!this.valid) return;
    for (const owner of panels.values()) sample(owner, 'manager-frame');
    if (counts.managerFrames % 240 === 0) emit('manager-heartbeat', {tid: uiThread, counts: {...counts},
      panels: Array.from(panels.values()).map(p => safe(() => state(p)))});
  }
}));
for (const [address, adjustment, reason] of [[0x144f560, 0, 'destructor'], [0x1450580, 0x10, 'recreate']]) {
  hooks.push(Interceptor.attach(at(address), {onEnter(args) {
    const panel = args[0].sub(adjustment), owner = panels.get(panel.toString());
    if (owner) { sample(owner, reason, true); panels.delete(panel.toString()); emit('retired', {reason, panel: panel.toString()}); }
  }}));
}
rpc.exports = {
  status() { return {stopped, counts, uiThread, logCount: logs, panels: Array.from(panels.keys()), virtualTargets: dynamic.size}; },
  dispose() {
    if (!stopped) { while (hooks.length) { hooks[hooks.length - 1].detach(); hooks.pop(); } stopped = true; panels.clear(); emit('disposed', {stopped}); }
    return {stopped, counts};
  }
};
emit('ready', {module: mod.path, base: mod.base.toString(), passive: true, managerRva: '0x8137c0',
  note: 'Select one army, close outer panel, wait 3s, reopen. No native calls or data writes.'});
