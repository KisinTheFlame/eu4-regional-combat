/* Isolated EU4 native UI prototype. No game commands or army writes.
 * Target SHA-256: 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e
 * Frida 17, Windows x64. Load only into work/game-stage/eu4.exe.
 */
'use strict';

// The unrestricted loader may place dbghelp.dll first in the module list.
// Never treat enumerateModules()[0] or Process.mainModule as the executable.
const candidates = Process.enumerateModules().filter(module => {
  const path = module.path.replace(/\\/g, '/').toLowerCase();
  return path.includes('/work/game-stage/') && path.endsWith('/eu4.exe');
});
if (Process.arch !== 'x64' || candidates.length !== 1) {
  throw new Error('Expected exactly one enumerated work/game-stage/eu4.exe; found ' + candidates.length);
}
const game = candidates[0];
const at = rva => game.base.add(rva);
const RV = {
  register: 0x144fb00, update: 0x1450660, recreate: 0x1450580,
  panelDestructor: 0x144f560, buttonDestructor: 0x10b5670,
  subscribe: 0xfbe3f0, unsubscribe: 0xfbe370, enableRight: 0x1593860,
  callbackVtable: 0x1cb80c8, guiButtonVtable: 0x1d58218,
  signalVtable: 0x1d581f8, panelVtable: 0x1d87088
};
const signatures = {
  register: '48 89 5c 24 08 48 89 74 24 10 48 89 7c 24 18 55',
  update: '48 89 5c 24 08 88 54 24 10 55 56 57 41 54 41 55',
  recreate: '40 53 48 83 ec 40 48 8b d9 48 8b 05 e8 f8 ee 00',
  panelDestructor: '48 89 5c 24 08 48 89 74 24 10 48 89 7c 24 18 41',
  buttonDestructor: '48 89 5c 24 08 57 48 83 ec 20 8b da 48 8b f9 e8',
  subscribe: '48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 20 80',
  unsubscribe: '40 53 48 83 ec 20 48 8b d9 48 8b 49 08 48 85 c9',
  enableRight: '88 91 61 01 00 00 c3'
};
function emit(event, data = {}) { send(Object.assign({ source: 'rc-ui', event }, data)); }
for (const [name, signature] of Object.entries(signatures)) {
  const expected = signature.split(' ').map(x => parseInt(x, 16));
  const actual = new Uint8Array(at(RV[name]).readByteArray(expected.length));
  if (expected.some((b, i) => actual[i] !== b)) throw new Error('Native prefix mismatch: ' + name);
}

const panels = new Map();
const byButton = new Map();
const byContext = new Map();
const retained = []; // Keep retired NativeCallback/context memory until safe script disposal.
const toggles = new Map(); // Prototype UI state only; no command or task is sent to the game.
const hooks = [];
const failures = new Set();
const nameBuffer = Memory.allocUtf8String('regional_combat_button');
let generation = 0;
let stopping = false;
let stopped = false;
let disposeResolve = null;
let callbackDepth = 0;
Script.pin();

function failOnce(key, error) {
  if (!failures.has(key)) { failures.add(key); emit('error', { key, message: String(error) }); }
}
function virtual(object, offset, result, args) {
  return new NativeFunction(object.readPointer().add(offset).readPointer(), result, args);
}
function engineString(p) {
  const length = p.add(0x10).readU64().toNumber();
  const capacity = p.add(0x18).readU64().toNumber();
  if (length < 0 || length > 128 || capacity < length) throw new Error('Unexpected engine string layout');
  return (capacity <= 15 ? p : p.readPointer()).readUtf8String(length);
}
function selected(binding) {
  const army = binding.panel.add(0x40).readPointer();
  if (army.isNull()) return null;
  // +0x20 is logged as opaque identity bytes only, not used as a reconstructed engine object.
  const opaqueId = army.add(0x20).readU64().toString(16);
  return { army: army.toString(), opaqueId, key: army.toString() + ':' + opaqueId };
}
function withBinding(context, body) {
  const binding = byContext.get(context.toString());
  if (!binding || !binding.linked || stopping) return;
  callbackDepth++;
  try { body(binding); }
  catch (error) { failOnce('callback:' + binding.generation, error); }
  finally { callbackDepth--; }
}
const left = new NativeCallback((context, event) => {
  withBinding(context, binding => {
    if (event.isNull() || !event.readPointer().equals(binding.button)) return;
    const unit = selected(binding);
    if (!unit) { emit('no-selection', { generation: binding.generation }); return; }
    const enabled = !toggles.get(unit.key);
    toggles.set(unit.key, enabled);
    event.add(0x10).writeU8(1); // Native click-event consumed byte, never an army field.
    emit('toggle', Object.assign({ generation: binding.generation, enabled,
      x: event.add(8).readS32(), y: event.add(12).readS32(), prototypeOnly: true }, unit));
  });
}, 'void', ['pointer', 'pointer']);
const right = new NativeCallback((context, button) => {
  withBinding(context, binding => {
    if (!button.equals(binding.button)) return;
    emit('settings-request', Object.assign({ generation: binding.generation, prototypeOnly: true,
      note: 'Settings event only; this probe does not open a settings window.' }, selected(binding) || {}));
  });
}, 'void', ['pointer', 'pointer']);
retained.push(left, right, nameBuffer);

function linked(signal, wrapper) {
  let node = signal.add(8).readPointer();
  for (let count = 0; !node.isNull() && count < 512; count++) {
    if (node.readPointer().equals(wrapper)) return true;
    node = node.add(0x10).readPointer();
  }
  return false;
}
function detach(binding, reason) {
  if (!binding || !binding.linked) return true;
  try {
    // Call while the button still exists: panel/recreate/button destructor entry, or UI update.
    if (!binding.signal.readPointer().equals(at(RV.signalVtable))) {
      throw new Error('Signal vtable changed; refusing to call a possibly stale object');
    }
    const dispatching = binding.signal.add(0x1c).readU8();
    if (dispatching !== 0 || callbackDepth !== 0) throw new Error('Cannot retire observer during dispatch');
    virtual(binding.signal, 0x10, 'void', ['pointer', 'pointer'])(binding.signal, binding.wrapper);
    if (linked(binding.signal, binding.wrapper)) throw new Error('Observer remains subscribed');
    virtual(binding.button, 0x170, 'void', ['pointer', 'uint8'])(binding.button, binding.oldRight);
    binding.linked = false;
    panels.delete(binding.panel.toString());
    byButton.delete(binding.button.toString());
    byContext.delete(binding.wrapper.toString());
    emit('unbound', { generation: binding.generation, reason });
    return true;
  } catch (error) {
    failOnce('detach:' + binding.generation + ':' + reason, error);
    // Keep callback memory and script pinned on uncertainty. Never unload live native callbacks.
    return false;
  }
}
function bind(panel, cause) {
  if (stopping || stopped || panel.isNull()) return;
  const key = panel.toString();
  try {
    if (!panel.readPointer().equals(at(RV.panelVtable))) throw new Error('Unexpected panel vtable');
    const root = panel.add(0x38).readPointer();
    if (root.isNull()) return;
    const existing = panels.get(key);
    if (existing) {
      if (!existing.root.equals(root)) failOnce('root-change:' + key, 'Unexpected root replacement; existing observer retained');
      return;
    }
    const button = virtual(root, 0x68, 'pointer', ['pointer', 'pointer'])(root, nameBuffer);
    if (button.isNull()) throw new Error('Custom GUI button not loaded; restart the staged game');
    const actualName = engineString(virtual(button, 0xa0, 'pointer', ['pointer'])(button));
    if (actualName !== 'regional_combat_button') throw new Error('Lookup returned fallback control: ' + actualName);
    if (!button.readPointer().equals(at(RV.guiButtonVtable))) throw new Error('Unexpected custom button vtable');
    const signal = button.add(0xc8);
    if (!signal.readPointer().equals(at(RV.signalVtable))) throw new Error('Unexpected callback signal vtable');
    if (!signal.add(0x20).readPointer().isNull()) throw new Error('Exclusive observer would bypass our subscription');
    if (!signal.readPointer().add(8).readPointer().equals(at(RV.subscribe)) ||
        !signal.readPointer().add(0x10).readPointer().equals(at(RV.unsubscribe))) {
      throw new Error('Native subscription ABI does not match');
    }
    if (!button.readPointer().add(0x170).readPointer().equals(at(RV.enableRight))) throw new Error('Right-click setter does not match');
    const wrapper = Memory.alloc(0x78);
    wrapper.writeByteArray(new Array(0x78).fill(0));
    wrapper.writePointer(at(RV.callbackVtable));
    wrapper.add(8).writePointer(wrapper); // Opaque context key into byContext.
    wrapper.add(0x48).writePointer(right);
    wrapper.add(0x70).writePointer(left);
    const binding = { panel, root, button, signal, wrapper, generation: ++generation,
      oldRight: button.add(0x161).readU8(), linked: false };
    retained.push(binding, wrapper);
    byContext.set(wrapper.toString(), binding);
    panels.set(key, binding);
    byButton.set(button.toString(), binding);
    // Mark potentially linked before crossing into native code. If the call throws
    // after insertion, disposal must still attempt native unsubscribe.
    binding.linked = true;
    virtual(signal, 8, 'void', ['pointer', 'pointer'])(signal, wrapper);
    if (!linked(signal, wrapper)) throw new Error('Native subscription was not observable in its list');
    virtual(button, 0x170, 'void', ['pointer', 'uint8'])(button, 1);
    emit('bound', { generation: binding.generation, cause, panel: key, button: button.toString(),
      wrapper: wrapper.toString(), subscriptions: signal.add(0x18).readU32(), rightEnabled: button.add(0x161).readU8() });
  } catch (error) { failOnce('bind:' + key, error); }
}
function finishStop() {
  if (!stopping || stopped || callbackDepth !== 0) return;
  for (const binding of Array.from(panels.values())) if (!detach(binding, 'dispose')) return;
  // All observer pointers have been removed before hook/callback code may unload.
  stopped = true;
  for (const hook of hooks) hook.detach();
  emit('disposed', { remainingBindings: panels.size });
  Script.unpin();
  if (disposeResolve) { disposeResolve(true); disposeResolve = null; }
}
try {
  hooks.push(Interceptor.attach(at(RV.register), {
    onEnter(args) { this.panel = args[0]; },
    onLeave() { if (stopping) finishStop(); else bind(this.panel, 'register'); }
  }));
  hooks.push(Interceptor.attach(at(RV.update), {
    onEnter(args) { this.panel = args[0]; },
    onLeave() { if (stopping) finishStop(); else bind(this.panel, 'update'); }
  }));
  hooks.push(Interceptor.attach(at(RV.recreate), {
    onEnter(args) { detach(panels.get(args[0].sub(0x10).toString()), 'recreate'); }
  }));
  hooks.push(Interceptor.attach(at(RV.panelDestructor), {
    onEnter(args) { detach(panels.get(args[0].toString()), 'panel-destructor'); }
  }));
  hooks.push(Interceptor.attach(at(RV.buttonDestructor), {
    onEnter(args) { detach(byButton.get(args[0].toString()), 'button-destructor'); }
  }));
} catch (error) {
  for (const hook of hooks) hook.detach();
  Script.unpin();
  throw error;
}
rpc.exports = {
  status() { return { stopping, stopped, bindings: Array.from(panels.values()).map(b => ({
    panel: b.panel.toString(), button: b.button.toString(), generation: b.generation, linked: b.linked
  })), toggleCount: toggles.size, errors: Array.from(failures) }; },
  dispose() {
    if (stopped) return Promise.resolve(true);
    if (disposeResolve) throw new Error('Dispose already pending');
    stopping = true;
    if (panels.size === 0) { finishStop(); return Promise.resolve(true); }
    // Native unsubscribe must execute on the next UI callback, not the RPC worker thread.
    return new Promise(resolve => { disposeResolve = resolve; });
  }
};
emit('ready', { module: game.path, base: game.base.toString(), prototypeOnly: true,
  instructions: 'Select one army after GUI reload. Left click logs toggle, right click logs settings-request.' });
