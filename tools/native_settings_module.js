/* Composable native settings UI, derived from native_settings_probe.js.
 * No shared update hook/replacement and no Script.pin/unpin. The caller owns
 * its UI NativeCallback, module lifetime and pin. Do not also load the standalone.
 * Call update(panel) AFTER originalUpdate on the game's UI thread. onEvent is
 * synchronous; enqueue integration work and process it after update returns.
 * Keep this factory result alive until disposeOnUi().safeToUnload === true.
 * Expected EXE SHA256: 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e.
 */
function createSettingsUI(module, onEvent) {
'use strict';
if (typeof onEvent !== 'function') throw Error('Settings onEvent must be a function');
const path = module.path.replace(/\\/g, '/').toLowerCase();
const configuredPath = typeof PROBE_CONFIG !== 'undefined' && typeof PROBE_CONFIG.path === 'string' ? PROBE_CONFIG.path.replace(/\\/g, '/').toLowerCase() : null;
if (Process.arch !== 'x64' || (!path.includes('/work/game-stage/') && path !== configuredPath) || !path.endsWith('/eu4.exe')) {
  throw Error('Settings UI requires the verified staged EU4 module');
}
const game = module, at = rva => game.base.add(rva);
const DEFAULT_RADIUS = 5, MIN_RADIUS = 0, MAX_RADIUS = 1000000;
const RV = { recreate: 0x1450580,
  panelDestructor: 0x144f560, buttonDestructor: 0x10b5670,
  subscribe: 0xfbe3f0, unsubscribe: 0xfbe370, enableRight: 0x1593860,
  show: 0x15aeb30, hide: 0x15aead0, enable: 0xfaab30, moveText: 0x152ae10,
  callbackVtable: 0x1cb80c8, buttonVtable: 0x1d58218, signalVtable: 0x1d581f8, panelVtable: 0x1d87088 };
const signatures = {
  recreate: '40 53 48 83 ec 40 48 8b d9 48 8b 05 e8 f8 ee 00',
  panelDestructor: '48 89 5c 24 08 48 89 74 24 10 48 89 7c 24 18 41',
  buttonDestructor: '48 89 5c 24 08 57 48 83 ec 20 8b da 48 8b f9 e8',
  subscribe: '48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 20 80',
  unsubscribe: '40 53 48 83 ec 20 48 8b d9 48 8b 49 08 48 85 c9',
  enableRight: '88 91 61 01 00 00 c3',
  show: '40 53 48 83 ec 20 80 b9 00 01 00 00 00 48 8b d9',
  hide: '40 53 48 83 ec 20 c6 81 c5 00 00 00 00 48 8b d9',
  enable: '48 8b 01 84 d2 74 07 48 ff a0 68 02 00 00 48 ff',
  moveText: '48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 57'
};
for (const [name, signature] of Object.entries(signatures)) {
  const expected = signature.split(' ').map(s => parseInt(s, 16));
  const actual = new Uint8Array(at(RV[name]).readByteArray(expected.length));
  if (expected.some((b, i) => actual[i] !== b)) throw Error('Native prefix mismatch: ' + name);
}
const eventErrors = [];
function emit(event, data = {}) {
  try { onEvent(Object.assign({ source: 'rc-settings', event,
    prototypeOnly: !(typeof PROBE_CONFIG !== 'undefined' && PROBE_CONFIG.combat === true) }, data)); }
  catch (error) {
    // A host event handler must not interrupt native unsubscribe/teardown.
    eventErrors.push({ event, message: String(error) });
  }
}
const panels = new Map(), byButton = new Map(), byContext = new Map(), states = new Map();
const retained = [], hooks = [], failures = new Set();
const names = { entry: 'regional_combat_button', minus: 'rc_settings_minus', plus: 'rc_settings_plus',
  apply: 'rc_settings_apply', cancel: 'rc_settings_cancel', title: 'rc_settings_title', radius: 'rc_settings_radius' };
const nativeNames = Object.fromEntries(Object.entries(names).map(([key, value]) => [key, Memory.allocUtf8String(value)]));
const moveText = new NativeFunction(at(RV.moveText), 'void', ['pointer', 'pointer', 'uint8']);
let stopping = false, stopped = false, callbackDepth = 0, generation = 0, uiThread = null;
function fail(key, error) {
  if (!failures.has(key)) { failures.add(key); emit('error', { key, message: String(error) }); }
}
function virtual(object, slot, result, args) {
  return new NativeFunction(object.readPointer().add(slot).readPointer(), result, args);
}
function engineString(object) {
  const length = object.add(16).readU64().toNumber(), capacity = object.add(24).readU64().toNumber();
  if (length < 0 || length > 128 || capacity < length) throw Error('Unexpected string');
  return (capacity <= 15 ? object : object.readPointer()).readUtf8String(length);
}
function shortText(object, value) {
  if (value.length > 15 || /[^\x20-\x7e]/.test(value)) throw Error('SSO text must be <=15 ASCII bytes');
  const input = Memory.alloc(32), bytes = new Array(32).fill(0);
  for (let i = 0; i < value.length; i++) bytes[i] = value.charCodeAt(i);
  input.writeByteArray(bytes); input.add(16).writeU64(value.length); input.add(24).writeU64(15);
  moveText(object, input, 0); // Native move setter consumes the SSO value.
  if (input.add(16).readU64().toNumber() !== 0) throw Error('Text setter did not consume source');
}
function buttonCall(control, slot, target, value) {
  if (!control.button.readPointer().equals(at(RV.buttonVtable)) ||
      !control.button.readPointer().add(slot).readPointer().equals(at(target))) throw Error('Button ABI changed');
  if (value === undefined) virtual(control.button, slot, 'void', ['pointer'])(control.button);
  else virtual(control.button, slot, 'void', ['pointer', 'uint8'])(control.button, value);
}
function selected(panel) {
  const army = panel.add(0x40).readPointer();
  if (army.isNull()) return null;
  const province = army.add(0xe8).readPointer();
  if (province.isNull()) return null;
  const provinceId = province.add(0x20).readS32();
  if (provinceId <= 0 || provinceId > 50000) throw Error('Invalid selected army province');
  const opaqueId = army.add(0x20).readU64().toString(16);
  return { army: army.toString(), opaqueId, key: army.toString() + ':' + opaqueId, provinceId };
}
function state(unit) {
  if (!states.has(unit.key)) states.set(unit.key, { enabled: false, radius: DEFAULT_RADIUS, centerProvinceId: null });
  return states.get(unit.key);
}
function details(owner, unit) {
  const committed = state(unit);
  return Object.assign({ generation: owner.generation, enabled: committed.enabled,
    committedRadius: committed.radius, radius: committed.radius,
    centerProvinceId: owner.draft ? owner.draft.centerProvinceId : committed.centerProvinceId,
    draftRadius: owner.draft ? owner.draft.radius : null }, unit);
}
function paint(owner) {
  const open = owner.draft !== null;
  const desiredText = { title: open ? 'RC Settings' : '', radius: open ? 'R ' + owner.draft.radius : '' };
  for (const role of ['title', 'radius']) if (owner.renderedText[role] !== desiredText[role]) {
    shortText(owner.texts[role], desiredText[role]);
    owner.renderedText[role] = desiredText[role];
  }
  // Native panel.show may show all children after our initial registration.
  // Reconcile actual state each frame, not just when the editor changes.
  for (const role of ['minus', 'plus', 'apply', 'cancel']) {
    const control = owner.controls[role];
    if ((control.button.add(0xc5).readU8() !== 0) !== open) {
      buttonCall(control, open ? 0x88 : 0x90, open ? RV.show : RV.hide);
    }
  }
  if (open) {
    buttonCall(owner.controls.minus, 0x80, RV.enable, owner.draft.radius > MIN_RADIUS ? 1 : 0);
    buttonCall(owner.controls.plus, 0x80, RV.enable, owner.draft.radius < MAX_RADIUS ? 1 : 0);
  }
}
function cancel(owner, reason, repaint = true) {
  if (!owner.draft) return;
  const discarded = owner.draft;
  owner.draft = null;
  if (repaint) paint(owner);
  emit('settings-cancelled', { generation: owner.generation, reason, army: discarded.army,
    opaqueId: discarded.opaqueId, centerProvinceId: discarded.centerProvinceId,
    discardedRadius: discarded.radius, committedRadius: states.get(discarded.key).radius });
}
function act(owner, action, captured) {
  const unit = selected(owner.panel);
  if (!unit || unit.key !== captured.key) { cancel(owner, 'selection-changed'); return; }
  const committed = state(unit);
  if (action === 'toggle') {
    cancel(owner, 'toggle');
    committed.enabled = !committed.enabled;
    if (committed.enabled) committed.centerProvinceId = unit.provinceId;
    emit('toggle', details(owner, unit)); return;
  }
  if (action === 'open') {
    if (owner.draft) cancel(owner, 'reopen');
    owner.draft = Object.assign({}, unit, { radius: committed.radius,
      centerProvinceId: committed.enabled ? committed.centerProvinceId : unit.provinceId });
    paint(owner); emit('settings-open', details(owner, unit)); return;
  }
  if (!owner.draft || owner.draft.key !== unit.key) return;
  if (action === 'minus' || action === 'plus') {
    const next = Math.max(MIN_RADIUS, Math.min(MAX_RADIUS, owner.draft.radius + (action === 'plus' ? 1 : -1)));
    if (next !== owner.draft.radius) {
      owner.draft.radius = next; paint(owner); emit('radius-changed', details(owner, unit));
    }
  } else if (action === 'apply') {
    committed.radius = owner.draft.radius;
    const appliedCenter = owner.draft.centerProvinceId;
    owner.draft = null; paint(owner);
    emit('settings-applied', Object.assign(details(owner, unit), { centerProvinceId: appliedCenter }));
  } else if (action === 'cancel') cancel(owner, 'cancel');
}
function callback(context, expectedButton, action, event) {
  const control = byContext.get(context.toString());
  if (!control || !control.linked || stopping || !control.button.equals(expectedButton)) return;
  callbackDepth++;
  try {
    const unit = selected(control.owner.panel);
    if (!unit) return;
    if (event) event.add(0x10).writeU8(1);
    // Only queue here; don't modify controls or subscription lists during dispatch.
    if (control.owner.queue.length < 32) control.owner.queue.push({ action, unit });
  } catch (e) { fail('callback:' + control.owner.generation, e); }
  finally { callbackDepth--; }
}
const left = new NativeCallback((context, event) => {
  if (event.isNull()) return;
  const control = byContext.get(context.toString());
  if (control) callback(context, event.readPointer(), control.role === 'entry' ? 'toggle' : control.role, event);
}, 'void', ['pointer', 'pointer']);
const right = new NativeCallback((context, button) => {
  const control = byContext.get(context.toString());
  if (control && control.role === 'entry') callback(context, button, 'open', null);
}, 'void', ['pointer', 'pointer']);
retained.push(left, right, ...Object.values(nativeNames));
function linked(control) {
  let node = control.signal.add(8).readPointer();
  for (let i = 0; !node.isNull() && i < 512; i++) {
    if (node.readPointer().equals(control.wrapper)) return true;
    node = node.add(0x10).readPointer();
  }
  return false;
}
function detachOwner(owner, reason) {
  if (!owner) return true;
  try {
    if (callbackDepth) throw Error('Cannot detach inside signal dispatch');
    // Verify every live target before changing any subscription.
    for (const c of Object.values(owner.controls)) if (c.linked &&
        (!c.signal.readPointer().equals(at(RV.signalVtable)) || c.signal.add(0x1c).readU8() !== 0)) throw Error('Signal changed or dispatching');
    cancel(owner, reason, false); owner.queue.length = 0;
    paint(owner);
    for (const c of Object.values(owner.controls)) if (c.linked) {
      virtual(c.signal, 0x10, 'void', ['pointer', 'pointer'])(c.signal, c.wrapper);
      if (linked(c)) throw Error('Observer still subscribed');
      if (c.role === 'entry') virtual(c.button, 0x170, 'void', ['pointer', 'uint8'])(c.button, c.oldRight);
      c.linked = false; byButton.delete(c.button.toString()); byContext.delete(c.wrapper.toString());
    }
    panels.delete(owner.panel.toString());
    emit('unbound', { generation: owner.generation, reason }); return true;
  } catch (e) { fail('detach:' + owner.generation + ':' + reason, e); return false; }
}
function bind(panel, cause) {
  if (stopping || stopped || panel.isNull() || panels.has(panel.toString())) return;
  try {
    if (!panel.readPointer().equals(at(RV.panelVtable))) throw Error('Unexpected army panel');
    const root = panel.add(0x38).readPointer(); if (root.isNull()) return;
    const owner = { panel, root, generation: ++generation, controls: {}, texts: {}, queue: [], draft: null, selectedKey: null, complete: false,
      renderedText: { title: '', radius: '' } };
    // Resolve and validate ALL controls before subscribing to any of them.
    for (const role of ['entry', 'minus', 'plus', 'apply', 'cancel']) {
      const button = virtual(root, 0x68, 'pointer', ['pointer', 'pointer'])(root, nativeNames[role]);
      if (button.isNull() || !button.readPointer().equals(at(RV.buttonVtable))) throw Error('Missing/wrong button: ' + role);
      if (engineString(virtual(button, 0xa0, 'pointer', ['pointer'])(button)) !== names[role]) throw Error('Button lookup fallback: ' + role);
      if (!button.readPointer().add(0x170).readPointer().equals(at(RV.enableRight))) throw Error('Right-click setter ABI: ' + role);
      const signal = button.add(0xc8);
      if (!signal.readPointer().equals(at(RV.signalVtable)) || !signal.add(0x20).readPointer().isNull() ||
          !signal.readPointer().add(8).readPointer().equals(at(RV.subscribe)) ||
          !signal.readPointer().add(0x10).readPointer().equals(at(RV.unsubscribe))) throw Error('Signal ABI: ' + role);
      owner.controls[role] = { owner, role, button, signal, linked: false, oldRight: button.add(0x161).readU8() };
    }
    for (const role of ['title', 'radius']) {
      const text = virtual(root, 0x98, 'pointer', ['pointer', 'pointer'])(root, nativeNames[role]);
      if (text.isNull() || text.readPointer().compare(game.base) < 0 ||
          text.readPointer().compare(game.base.add(game.size)) >= 0 || text.add(0x118).readPointer().isNull()) throw Error('Text object validation: ' + role);
      // The supplied fragment starts empty. Do not call an unverified text name vslot.
      if (engineString(text.add(0x170)) !== '') throw Error('Settings text must start empty: ' + role);
      owner.texts[role] = text;
    }
    if (owner.texts.title.equals(owner.texts.radius)) throw Error('Text lookup returned shared fallback');
    retained.push(owner); panels.set(panel.toString(), owner);
    paint(owner);
    for (const c of Object.values(owner.controls)) {
      c.wrapper = Memory.alloc(0x78); c.wrapper.writeByteArray(new Array(0x78).fill(0));
      c.wrapper.writePointer(at(RV.callbackVtable)); c.wrapper.add(8).writePointer(c.wrapper);
      c.wrapper.add(0x48).writePointer(right); c.wrapper.add(0x70).writePointer(left);
      retained.push(c.wrapper); byContext.set(c.wrapper.toString(), c); byButton.set(c.button.toString(), c);
      c.linked = true; virtual(c.signal, 8, 'void', ['pointer', 'pointer'])(c.signal, c.wrapper);
      if (!linked(c)) throw Error('Subscription not visible: ' + c.role);
      if (c.role === 'entry') virtual(c.button, 0x170, 'void', ['pointer', 'uint8'])(c.button, 1);
    }
    owner.complete = true;
    emit('bound', { generation: owner.generation, panel: panel.toString(), cause,
      buttons: Object.fromEntries(Object.entries(owner.controls).map(([k, c]) => [k, c.button.toString()])),
      texts: Object.fromEntries(Object.entries(owner.texts).map(([k, p]) => [k, { pointer: p.toString(), vtableRva: p.readPointer().sub(game.base).toString() }])) });
  } catch (e) { fail('bind:' + panel.toString(), e); }
}
function finishStop() {
  if (!stopping || stopped || callbackDepth) return;
  for (const owner of Array.from(panels.values())) if (!detachOwner(owner, 'dispose')) return;
  try {
    while (hooks.length) { hooks[hooks.length - 1].detach(); hooks.pop(); }
  } catch (error) { fail('detach-lifecycle-hooks', error); return; }
  stopped = true;
  emit('disposed', { stopped: true, remainingPanels: panels.size, remainingBindings: byContext.size });
}
function update(panel, cause) {
  if (stopping) { finishStop(); return; }
  bind(panel, cause);
  const owner = panels.get(panel.toString()); if (!owner || !owner.complete) return;
  try {
    if (!panel.add(0x38).readPointer().equals(owner.root)) throw Error('Unexpected root replacement');
    const unit = selected(panel), key = unit ? unit.key : null;
    if (owner.selectedKey !== key) {
      cancel(owner, 'selection-changed'); owner.queue.length = 0;
      emit('selection-changed', { generation: owner.generation, previousKey: owner.selectedKey, unit });
      owner.selectedKey = key;
    }
    for (const action of owner.queue.splice(0)) act(owner, action.action, action.unit);
    paint(owner);
  } catch (e) { fail('update:' + owner.generation, e); }
}

// These three hooks only protect borrowed GUI objects. Shared update ownership
// belongs exclusively to the caller; registration occurs on first update().
try {
  hooks.push(Interceptor.attach(at(RV.recreate), { onEnter(a) {
    detachOwner(panels.get(a[0].sub(0x10).toString()), 'recreate');
  } }));
  hooks.push(Interceptor.attach(at(RV.panelDestructor), { onEnter(a) {
    detachOwner(panels.get(a[0].toString()), 'panel-destructor');
  } }));
  hooks.push(Interceptor.attach(at(RV.buttonDestructor), { onEnter(a) {
    const control = byButton.get(a[0].toString());
    if (control) detachOwner(control.owner, 'button-destructor');
  } }));
} catch (error) {
  // No update/binding can have run before the factory returns.
  hooks.forEach(h => h.detach());
  throw error;
}
function status() {
  return { stopping, stopped, safeToUnload: stopped && panels.size === 0 && byContext.size === 0 && hooks.length === 0,
    uiThread, callbackDepth, remainingBindings: byContext.size, remainingPanels: panels.size,
    retainedAllocationCount: retained.length, lifecycleHooks: hooks.length,
    panels: Array.from(panels.values()).map(p => ({ generation: p.generation,
      panel: p.panel.toString(), root: p.root.toString(), complete: p.complete, draft: p.draft, pending: p.queue.length })),
    states: Array.from(states.entries()), errors: Array.from(failures), eventErrors: eventErrors.slice() };
}
const api = Object.freeze({
  disableState(army, armyId, reason) {
    const key = army + ':' + uint64(armyId).toString(16), value = states.get(key);
    if (value) value.enabled = false;
    // No native calls here: lifecycle/manual hooks may invoke this method.
    for (const owner of panels.values()) if (owner.draft && owner.draft.key === key) owner.draft = null;
    return { disabled: !!value, reason };
  },
  clearStates() { states.clear(); for (const owner of panels.values()) { owner.draft = null; owner.queue.length = 0; } },
  restoreState(value) {
    const key = value.army + ':' + uint64(value.armyId).toString(16);
    states.set(key, { enabled: value.enabled, radius: value.radius, centerProvinceId: value.centerProvinceId });
  },
  update(panel) {
    if (stopped) return { stopped, safeToUnload: true };
    const thread = Process.getCurrentThreadId();
    if (uiThread === null) uiThread = thread;
    if (uiThread !== thread) throw Error('Settings update must stay on its UI thread');
    update(panel, 'caller-update');
    return { stopped, remainingBindings: byContext.size };
  },
  suspendOnUi(panel, reason = 'panel-closed') {
    if (stopped) return { stopped, safeToUnload: true };
    if (uiThread === null || Process.getCurrentThreadId() !== uiThread) throw Error('Suspend on established settings UI thread');
    const owner = panels.get(panel.toString());
    if (owner) {
      cancel(owner, reason); owner.queue.length = 0;
      owner.selectedKey = null;
    }
    return { stopped, remainingBindings: byContext.size };
  },
  status,
  disposeOnUi() {
    if (uiThread !== null && Process.getCurrentThreadId() !== uiThread) {
      return Object.assign(status(), { disposalError: 'Call disposeOnUi on the established UI thread' });
    }
    stopping = true;
    finishStop();
    // Failure is explicit. Retain this api/callback memory and the caller's pin.
    return status();
  }
});
emit('ready', { module: game.path, base: game.base.toString(), defaultRadius: DEFAULT_RADIUS,
  radiusBounds: [MIN_RADIUS, MAX_RADIUS], composable: true });
return api;
}
