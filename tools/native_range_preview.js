/* Native map preview and optional shared combat host.
 * SHA256 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e.
 * RPC enable(config?), disable(), status(), dispose(). Enable starts OFF.
 * With PROBE_CONFIG.settings=true, prepend native_settings_module.js and
 * native_geography.js. Follow revisioned preview-request events; toggling only
 * changes configuration and preview. PROBE_CONFIG.combat=true additionally
 * connects guarded combat RPCs; preview-only mode never submits army orders.
 * Native calls run from UI update/manager replacements, never the RPC thread.
 * Settings mode owns manager8137C0 too; do not load another manager replacement.
 */
'use strict';
const modules = Process.enumerateModules().filter(m => {
  const path = m.path.replace(/\\/g, '/').toLowerCase();
  const configured = typeof PROBE_CONFIG !== 'undefined' && typeof PROBE_CONFIG.path === 'string' ? PROBE_CONFIG.path.replace(/\\/g, '/').toLowerCase() : null;
  return (configured ? path === configured : path.includes('/work/game-stage/')) && path.endsWith('/eu4.exe');
});
if (Process.arch !== 'x64' || modules.length !== 1) throw Error('Ambiguous staged EXE');
const mod = modules[0], at = rva => mod.base.add(rva);
const signatures = [
  [0x8137c0, '48 8b c4 88 50 10 55 53 56 57 41 54 41 55 41 56'],
  [0x1450660, '48 89 5c 24 08 88 54 24 10 55 56 57 41 54 41 55'],
  [0x12fdcb0, '48 8b c4 89 50 10 55 53 56 57 41 54 41 55 41 56'],
  [0x12fd9b0, '48 89 5c 24 08 48 89 6c 24 18 56 57 41 54 41 56'],
  [0x10a8c30, '48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 48'],
  [0x821ff0, '48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 48']
];
for (const [rva, signature] of signatures) {
  const expected = signature.split(' ').map(x => parseInt(x, 16));
  const actual = new Uint8Array(at(rva).readByteArray(expected.length));
  if (expected.some((b, i) => actual[i] !== b)) throw Error('Prefix mismatch ' + rva.toString(16));
}
const setMode = new NativeFunction(at(0x821ff0), 'void', ['pointer', 'int', 'uint8', 'uint8']);
// An Interceptor onEnter/onLeave listener suppresses nested Interceptor hooks.
// A replacement runs outside that TLS listener guard: its native calls remain observable.
const updateAddress = at(0x1450660);
// Forwarded engine functions must keep the engine's native exception handling.
// Frida's default `steal` would unwind it and turn it into a JS "system error".
const forwardOptions = { abi: 'win64', scheduling: 'cooperative', exceptions: 'propagate' };
const originalUpdate = new NativeFunction(updateAddress, 'void', ['pointer', 'uint8'], forwardOptions);
const managerAddress = at(0x8137c0);
const originalManager = new NativeFunction(managerAddress, 'void', ['pointer', 'uint8'], forwardOptions);
let updateReplaced = false, managerReplaced = false, managerDepth = 0, currentPanel = null;
let installationReady = false, installationError = null, settingsFactoryUnconfirmed = false;
const emit = (event, details = {}) => send(Object.assign({ source: 'rc-preview', event }, details));
const hooks = [], frames = new Map(), queue = [];
let enabled = false, stopped = false, pumping = false, saved = null, ticket = null;
let uiThread = null, renderThread = null, generation = 0, lastError = null;
let applied = 0, restorationSuccessful = null, geographyReader = null;
let config = Object.freeze({ centerProvinceId: 149, provinceIds: Object.freeze([149, 151]), radius: null });
const COLOR = [255, 75, 20, 255];
const CENTER_COLOR = [0, 200, 255, 255]; // BGRA gold distinguishes the fixed center.
const settingsEnabled = typeof PROBE_CONFIG !== 'undefined' && PROBE_CONFIG.settings === true;
if (settingsEnabled && typeof createSettingsUI !== 'function') throw Error('Settings helper is not loaded');
let settingsUI = null, settingsRevision = 0, settingsIntent = null, settingsFingerprint = null;
let combatRuntime = null, combatFactoryUnconfirmed = false;
let saveBridge = null;
const combatEnabled = typeof PROBE_CONFIG !== 'undefined' && PROBE_CONFIG.combat === true;
if (combatEnabled && (!settingsEnabled || typeof createCombatRuntime !== 'function')) throw Error('Combat requires settings and runtime helper');
const settingsEvents = [];
Script.pin();

function armyId(value) {
  if (typeof value !== 'string' || !/^(?:0x)?[0-9a-f]+$/i.test(value)) throw Error('Invalid army ID');
  return '0x' + value.toLowerCase().replace(/^0x/, '').replace(/^0+(?=.)/, '');
}
function settingsSnapshot(panel) {
  if (!panel) return { identity: null, intent: null };
  const status = settingsUI.status();
  const owner = status.panels.find(p => p.panel === panel.toString() && p.complete);
  if (!owner || status.stopping) return { identity: null, intent: null };
  if (!panelVisible(panel, owner)) return { identity: owner.panel + ':' + owner.generation + ':closed', intent: null };
  const army = panel.add(0x40).readPointer();
  if (army.isNull()) return { identity: null, intent: null };
  const id = army.add(0x20).readU64().toString(16), key = army.toString() + ':' + id;
  const state = status.states.find(pair => pair[0] === key);
  const draft = owner.draft && owner.draft.key === key ? owner.draft : null;
  const committed = state ? state[1] : null;
  const identity = key + ':' + owner.generation;
  if (!draft && (!committed || !committed.enabled)) return { identity, intent: null };
  const source = draft || committed;
  return { identity, intent: { army: army.toString(), armyId: armyId(id),
    centerProvinceId: source.centerProvinceId, radius: source.radius, draft: draft !== null } };
}
function panelVisible(panel, owner) {
  if (!panel.readPointer().equals(at(0x1d87088))) throw Error('Panel lifetime changed');
  const root = panel.add(0x38).readPointer();
  if (root.toString() !== owner.root || !root.readPointer().equals(at(0x1d926b0)) ||
      !root.add(0x30).readPointer().equals(at(0x1d929d0))) throw Error('Panel root visibility ABI changed');
  const value = root.add(0xf5).readU8();
  if (value !== 0 && value !== 1) throw Error('Invalid panel visibility byte');
  return value !== 0;
}
function reconcileSettings(panel) {
  if (!settingsUI) return;
  // Events may originate in destructor listeners. Native refresh is deferred to
  // this replacement callback, outside Frida's nested-listener suppression.
  settingsEvents.splice(0).forEach(event => {
    if (typeof combatRuntime !== 'undefined' && combatRuntime) combatRuntime.onSettings(event);
    send(event);
  });
  const snapshot = settingsSnapshot(panel), fingerprint = JSON.stringify(snapshot);
  if (fingerprint === settingsFingerprint) return;
  settingsRevision++; settingsIntent = null; settingsFingerprint = null;
  // Invalidate first. If restoration fails, no stale/new enable is authorized.
  disable('settings-intent-changed');
  settingsIntent = snapshot.intent; settingsFingerprint = fingerprint;
  emit('preview-request', { revision: settingsRevision, intent: settingsIntent, ordersPermitted: false });
}
function expectSettings(value, panel, requireScope = false) {
  if (!settingsUI) return;
  const live = settingsSnapshot(panel);
  if (!value || !settingsIntent || value.revision !== settingsRevision ||
      armyId(value.armyId) !== settingsIntent.armyId ||
      JSON.stringify(live) !== settingsFingerprint) throw Error('Stale preview request: revision or army changed');
  if (requireScope && (value.centerProvinceId !== settingsIntent.centerProvinceId ||
      value.radius !== settingsIntent.radius || !Array.isArray(value.provinceIds) ||
      !value.provinceIds.includes(settingsIntent.centerProvinceId))) throw Error('Preview scope differs from current settings');
}
function disposeSettingsOnUi() {
  if (!settingsUI) return null;
  const proof = settingsUI.disposeOnUi();
  if (!proof.stopped || !proof.safeToUnload) throw Error('Settings cleanup unconfirmed: ' + JSON.stringify(proof));
  return proof;
}
function finishDispose(result) {
  // Never release borrowed callbacks merely because the map has been restored.
  if (settingsFactoryUnconfirmed) throw Error('Settings factory cleanup unconfirmed; retain script until target exit');
  if (typeof combatFactoryUnconfirmed !== 'undefined' && combatFactoryUnconfirmed) throw Error('Combat factory cleanup unconfirmed');
  if (typeof saveBridge !== 'undefined' && saveBridge && !saveBridge.status().safeToUnload) throw Error('Await savedispose before disposing the shared runtime');
  if (typeof combatRuntime !== 'undefined' && combatRuntime) {
    const proof = combatRuntime.disposeOnUi();
    if (!proof.stopped || !proof.safeToUnload) throw Error('Combat cleanup unconfirmed');
  }
  const settingsProof = disposeSettingsOnUi();
  while (hooks.length) { hooks[hooks.length - 1].detach(); hooks.pop(); }
  if (updateReplaced) { Interceptor.revert(updateAddress); updateReplaced = false; }
  if (managerReplaced) { Interceptor.revert(managerAddress); managerReplaced = false; }
  stopped = true;
  settingsEvents.splice(0).forEach(event => send(event));
  emit('disposed', Object.assign({ stopped: true, settingsProof }, result));
  setImmediate(() => Script.unpin());
}

function scope() { return { centerProvinceId: config.centerProvinceId, provinceIds: config.provinceIds,
  radius: config.radius, scopeKind: 'explicit-province-set' }; }
function configure(value) {
  if (value === undefined || value === null) return;
  const ids = value.provinceIds === undefined ? config.provinceIds : value.provinceIds;
  const center = value.centerProvinceId === undefined ? config.centerProvinceId : value.centerProvinceId;
  const radius = value.radius === undefined ? config.radius : value.radius;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 5000 ||
      ids.some(id => !Number.isInteger(id) || id <= 0 || id > 50000) ||
      !Number.isInteger(center) || center <= 0 || center > 50000 ||
      (radius !== null && (!Number.isFinite(radius) || radius < 0))) throw Error('Invalid preview configuration');
  config = Object.freeze({ centerProvinceId: center, provinceIds: Object.freeze([...new Set(ids)].sort((a, b) => a - b)), radius });
}
function manager() {
  const game = at(0x233fe78).readPointer(), m = game.add(0x1e00).readPointer();
  if (m.isNull() || !m.readPointer().equals(at(0x1cb8460)) ||
      !m.readPointer().add(0xc8).readPointer().equals(at(0x821ff0))) throw Error('Manager ABI mismatch');
  return m;
}
function getMode(m) {
  const mode = m.add(0x2c).readS32();
  if (mode < 0 || mode > 0x4c) throw Error('Unexpected map mode');
  return mode;
}
function layout() {
  const map = at(0x233fed8).readPointer(), first = map.add(0x6f0).readPointer();
  const end = map.add(0x6f8).readPointer(), bytes = Number(end.sub(first).toString());
  if (first.isNull() || bytes <= 0 || bytes % 0x2e10 !== 0 || bytes / 0x2e10 > 50000) throw Error('Province vector bounds');
  return { first, count: bytes / 0x2e10 };
}
function error(where, e) {
  const message = String(e);
  if (lastError !== where + ':' + message) emit('error', { where, message, generation,
    stack: e && typeof e.stack === 'string' ? e.stack.slice(0, 4096) : null });
  lastError = where + ':' + message;
}
function forwardOriginal(name, fn, receiver, flag) {
  try { return fn(receiver, flag); }
  catch (e) {
    const counts = forwardOriginal.failures || (forwardOriginal.failures = new Map());
    const count = (counts.get(name) || 0) + 1; counts.set(name, count);
    let observedWorld = null;
    try {
      const w = at(0x233fe78).readPointer();
      observedWorld = { pointer: w.toString(), day: w.isNull() ? null : w.add(0x1dd0).readS32(),
        dailyUpdating: w.isNull() ? null : w.add(0x1e10).readU8() };
    } catch (_) { observedWorld = { unreadable: true }; }
    let nativeFrames = null;
    try { if (e && e.context && typeof Thread !== 'undefined') nativeFrames = Thread.backtrace(e.context, Backtracer.ACCURATE).slice(0, 16).map(p => p.toString()); }
    catch (_) { nativeFrames = ['unavailable']; }
    if (count <= 3 || (count & (count - 1)) === 0) emit('native-forward-error', { name, count, receiver: receiver.toString(), flag, threadId: Process.getCurrentThreadId(),
      managerDepth, world: observedWorld, message: String(e),
      stack: e && typeof e.stack === 'string' ? e.stack.slice(0, 4096) : null,
      nativeType: e && typeof e.type === 'string' ? e.type : null,
      nativeAddress: e && e.address ? String(e.address) : null,
      nativeFrames,
      handling: 'Original call failed; not retried; combat disabled; exception rethrown' });
    if (typeof combatRuntime !== 'undefined' && combatRuntime) combatRuntime.boundaryFailure('native-forward-' + name);
    throw e;
  }
}
function installRendererHooks() {
hooks.push(Interceptor.attach(at(0x12fd9b0), {
  onEnter(args) {
    this.tid = Process.getCurrentThreadId();
    const stack = frames.get(this.tid) || []; frames.set(this.tid, stack);
    this.frame = { valid: false, tid: this.tid }; stack.push(this.frame);
    try {
      const d = args[0], dim0 = d.add(8).readS32(), dim1 = d.add(12).readS32();
      if (dim0 <= 0 || dim1 <= 0 || dim0 * dim1 > 1000000) throw Error('Color capacity invalid');
      Object.assign(this.frame, { valid: true, descriptor: d, data: d.readPointer(),
        capacity: dim0 * dim1, mode: args[1].toInt32(), option: args[2].toInt32() });
    } catch (e) { error('fill', e); }
  },
  onLeave() {
    const stack = frames.get(this.tid); stack.pop(); if (!stack.length) frames.delete(this.tid);
  }
}));
hooks.push(Interceptor.attach(at(0x12fdcb0), {
  onEnter(args) { this.buffer = args[0]; this.option = args[1].toInt32(); this.tid = Process.getCurrentThreadId(); },
  onLeave() {
    if (!enabled && !ticket) return;
    try {
      const stack = frames.get(this.tid), f = stack && stack[stack.length - 1];
      if (!f || !f.valid || f.option !== this.option ||
          !f.data.add(f.capacity * 4).equals(this.buffer)) throw Error('Secondary buffer does not match parent fill');
      const provinces = layout();
      if (provinces.count > f.capacity) throw Error('Province vector exceeds color capacity');
      // Read the full allocation before any writes; rejects inaccessible/partial layers.
      this.buffer.readByteArray(f.capacity * 4);
      if (ticket && ticket.tid === this.tid && ticket.mode === f.mode) ticket.secondaryValidated = true;
      if (!enabled || f.mode !== 12 || this.option !== 26) return;
      if (this.tid !== uiThread) throw Error('Unexpected preview render thread');
      if (!saved || !manager().equals(saved.manager)) throw Error('Manager changed during preview');
      renderThread = this.tid;
      const wanted = new Set(config.provinceIds), plan = []; let centerFound = false;
      for (let i = 0; i < provinces.count; i++) {
        const id = provinces.first.add(i * 0x2e10 + 0x20).readS32();
        if (id === config.centerProvinceId) centerFound = true;
        if (wanted.has(id)) { plan.push({ id, index: i, before: Array.from(new Uint8Array(this.buffer.add(i * 4).readByteArray(4))) }); wanted.delete(id); }
      }
      if (wanted.size || !centerFound) throw Error('Configured province IDs absent from current vector');
      // No game pointers/IDs are cached; each fill validates the current vector and allocation.
      for (const p of plan) this.buffer.add(p.index * 4).writeByteArray(p.id === config.centerProvinceId ? CENTER_COLOR : COLOR);
      applied++;
      if (ticket && ticket.tid === this.tid) ticket.applied = true;
      if (applied <= 6 || ticket) emit('colored', Object.assign({ generation, tid: this.tid,
        count: provinces.count, capacity: f.capacity, colorBytes: COLOR, centerColorBytes: CENTER_COLOR, plan }, scope()));
    } catch (e) { error('secondary', e); if (ticket) ticket.error = String(e); }
  }
}));
hooks.push(Interceptor.attach(at(0x10a8c30), {
  onEnter(args) { this.ownTicket = ticket && ticket.tid === Process.getCurrentThreadId() && ticket.mode === args[1].toInt32() ? ticket : null; },
  onLeave() { if (this.ownTicket) this.ownTicket.rendererCompleted = true; }
}));
}
function refresh(m, mode, force) {
  if (Process.getCurrentThreadId() !== uiThread) throw Error('Native refresh outside UI thread');
  if (!manager().equals(m)) throw Error('Manager changed before refresh');
  const current = { tid: uiThread, mode, secondaryValidated: false, rendererCompleted: false, applied: false, error: null };
  ticket = current;
  try { setMode(m, mode, 0, force); }
  finally { ticket = null; }
  if (getMode(m) !== mode || !current.secondaryValidated || !current.rendererCompleted || current.error) {
    throw Error('Refresh unconfirmed: ' + JSON.stringify(current));
  }
  return current;
}
function disable(reason) {
  enabled = false; // Native generator must run with our override already inactive.
  if (!saved) return { enabled: false, restorationSuccessful: restorationSuccessful, noSavedMode: true };
  const original = saved;
  restorationSuccessful = false;
  const proof = refresh(original.manager, original.mode, 1);
  restorationSuccessful = true; saved = null;
  emit('restored', Object.assign({ reason, restoredMode: original.mode, restorationSuccessful,
    nativeRefreshCompleted: proof.rendererCompleted, tid: uiThread }, scope()));
  return { enabled: false, restoredMode: original.mode, restorationSuccessful };
}
function run(job, panel) {
  if (job.kind.startsWith('combat')) {
    if (!combatRuntime) throw Error('Combat runtime unavailable');
    const method = { combatsnapshot: 'snapshot', combatcommand: 'command', combatdisable: 'disable', combatrestore: 'restore' }[job.kind];
    if (!method) throw Error('Unknown combat RPC');
    return combatRuntime[method](job.value);
  }
  if (job.kind === 'geography') {
    expectSettings(job.value, panel);
    if (typeof createGeographyReader !== 'function') throw Error('Geography helper is not loaded');
    if (!geographyReader) geographyReader = createGeographyReader(mod.base);
    const result = geographyReader.read({panel, uiThreadId: uiThread});
    expectSettings(job.value, panel);
    if (settingsUI && armyId(result.armyId) !== settingsIntent.armyId) throw Error('Geography army changed');
    return settingsUI ? Object.assign(result, { revision: settingsRevision, previewIntent: settingsIntent }) : result;
  }
  if (job.kind === 'enable') {
    expectSettings(job.value, panel, true);
    configure(job.value);
    const m = manager();
    if (!saved) saved = { manager: m, mode: getMode(m) };
    if (!m.equals(saved.manager)) throw Error('Cannot reuse preview after manager replacement');
    enabled = true; generation++; applied = 0; lastError = null; restorationSuccessful = null;
    try {
      const proof = refresh(m, 12, getMode(m) === 12 ? 1 : 0);
      if (!proof.applied) throw Error('Preview did not apply in the requested refresh');
      const result = Object.assign({ enabled: true, generation, savedMode: saved.mode, tid: uiThread }, scope(),
        settingsUI ? { revision: settingsRevision, armyId: settingsIntent.armyId } : {});
      emit('enabled', result); return result;
    } catch (e) {
      try { disable('enable-failed'); } catch (restoreError) { error('restore-after-enable-failure', restoreError); }
      throw e;
    }
  }
  const result = disable(job.kind);
  if (job.kind === 'dispose') {
    // Failure keeps the shared update, renderer hooks, callbacks and pin alive.
    finishDispose(result);
  }
  return Object.assign({ stopped }, result);
}
function uiWorldReady() {
  try {
    const world = at(0x233fe78).readPointer();
    // A manager frame can be nested in the daily update even at depth one.
    // Defer all GUI calls, rendering and queue consumption until daily work ends.
    return !world.isNull() && world.add(0x1e10).readU8() === 0;
  } catch (e) { error('world-ready', e); return false; }
}
function pump(panel, hidden = false) {
  if (stopped || pumping || (!settingsUI && !queue.length)) return;
  if (!uiWorldReady()) return;
  const tid = Process.getCurrentThreadId();
  if (uiThread !== null && uiThread !== tid) { error('UI-thread', 'UI update thread changed'); return; }
  uiThread = tid; pumping = true;
  let job = null;
  try {
    if (settingsUI && !installationError) {
      if (panel) {
        if (hidden) settingsUI.suspendOnUi(panel, 'panel-closed');
        else settingsUI.update(panel);
      }
      reconcileSettings(panel);
    }
    if (typeof combatRuntime !== 'undefined' && combatRuntime) combatRuntime.pump(tid);
    job = queue.shift();
    if (job) job.resolve(run(job, panel));
  }
  catch (e) {
    error(job ? job.kind : 'settings-update', e);
    if (!job) job = queue.shift();
    if (job) job.reject(new Error(String(e)));
  }
  finally { pumping = false; }
}
const updateReplacement = new NativeCallback(function (panel, updateFlag) {
  // Forward the exact recovered native ABI before processing our pending action.
  forwardOriginal('army-panel-update', originalUpdate, panel, updateFlag);
  currentPanel = panel;
  pump(panel);
}, 'void', ['pointer', 'uint8']);
function pumpClosedSettings() {
  const owner = currentPanel && settingsUI.status().panels.find(p => p.panel === currentPanel.toString());
  // The module's destructor hooks retire ownership before native frees occur.
  // Never dereference the cached panel after its owner has disappeared.
  if (!owner) { currentPanel = null; pump(null, true); }
  else if (!panelVisible(currentPanel, owner)) pump(currentPanel, true);
}
const managerReplacement = new NativeCallback(function (m, flag) {
  managerDepth++;
  try { forwardOriginal('manager-update', originalManager, m, flag); }
  finally { managerDepth--; }
  if (managerDepth || stopped || pumping || !settingsUI) return;
  try {
    if (!manager().equals(m)) throw Error('Unexpected settings manager receiver');
    pumpClosedSettings();
    if (combatRuntime && uiWorldReady()) combatRuntime.pump(Process.getCurrentThreadId());
  } catch (e) { error('manager-close-pump', e); }
}, 'void', ['pointer', 'uint8']);
function enqueue(kind, value) {
  if (stopped) return Promise.reject(Error('Preview disposed'));
  if (installationError && kind !== 'dispose') return Promise.reject(Error('Preview installation failed; disposal only'));
  if (queue.length || pumping) return Promise.reject(Error('Another preview operation is pending'));
  return new Promise((resolve, reject) => queue.push({ kind, value, resolve, reject }));
}
rpc.exports = {
  savestatus() { return saveBridge ? saveBridge.status() : { available: false, safeToUnload: true }; },
  savedispose() { return saveBridge ? saveBridge.dispose() : { available: false, safeToUnload: true }; },
  combatstate() { return combatRuntime ? combatRuntime.status() : { available: false }; },
  combatsnapshot(value) { return enqueue('combatsnapshot', value); },
  combatcommand(value) { return enqueue('combatcommand', value); },
  combatdisable(value) { return enqueue('combatdisable', value); },
  combatrestore(value) { return enqueue('combatrestore', value); },
  geography(value) { return enqueue('geography', value); },
  settingsstatus() { return { available: settingsUI !== null, revision: settingsRevision, intent: settingsIntent,
    panelCloseSupported: settingsEnabled, module: settingsUI ? settingsUI.status() : null }; },
  enable(value) { return enqueue('enable', value); },
  disable() { return enqueue('disable'); },
  dispose() {
    if (stopped) return { stopped, restorationSuccessful };
    if (installationError && !updateReplaced && !managerReplaced && !saved) {
      // No dispatch remains. This can only retire an unbound module; its own
      // established-thread check refuses native GUI teardown from RPC threads.
      finishDispose({ installationRollback: true });
      return { stopped, installationRollback: true };
    }
    return enqueue('dispose');
  },
  cancelpending() {
    if (pumping) return { cancelled: false, reason: 'native-operation-active' };
    const jobs = queue.splice(0);
    jobs.forEach(job => job.reject(Error('Pending preview operation cancelled by host')));
    return { cancelled: true, count: jobs.length, enabled };
  },
  status() { return Object.assign({ enabled, stopped, generation, uiThread, renderThread, pending: queue.length,
    installationReady, installationError, settingsFactoryUnconfirmed, updateReplaced, managerReplaced, remainingHooks: hooks.length,
    activeOperation: pumping, savedMode: saved ? saved.mode : null, applied, restorationSuccessful, lastError }, scope()); }
};
function install() {
  try {
    installRendererHooks();
    if (settingsEnabled) {
      settingsFactoryUnconfirmed = true;
      settingsUI = createSettingsUI(mod, event => settingsEvents.push(event));
      settingsFactoryUnconfirmed = false;
    }
    if (typeof combatEnabled !== 'undefined' && combatEnabled) {
      if (typeof createNativeSaveBridge !== 'function') throw Error('Combat requires save bridge helper');
      combatFactoryUnconfirmed = true;
      combatRuntime = createCombatRuntime(mod, { emit: event => send(event), singlePlayerConfirmed: PROBE_CONFIG.singlePlayerConfirmed === true, externalLoadEvents: true,
        disableSettings: (army, armyId, reason) => settingsUI.disableState(army, armyId, reason),
        clearSettings: () => settingsUI.clearStates(), restoreSettings: value => settingsUI.restoreState(value) });
      combatFactoryUnconfirmed = false;
      saveBridge = createNativeSaveBridge(mod.base, { freeze: () => combatRuntime.freeze(),
        emit: event => { combatRuntime.onSaveEvent(event); send(event); }, sessionPrefix: 'regional-combat-save/' + Process.id + '/' + Date.now() });
      saveBridge.start();
    }
    Interceptor.replace(updateAddress, updateReplacement); updateReplaced = true;
    if (settingsEnabled) { Interceptor.replace(managerAddress, managerReplacement); managerReplaced = true; }
    installationReady = true;
    return true;
  } catch (e) {
    installationError = String(e);
    if (typeof saveBridge !== 'undefined' && saveBridge) saveBridge.dispose().catch(disposeError => error('save-bridge-rollback', disposeError));
    let rollbackError = null;
    try { finishDispose({ installationRollback: true }); }
    catch (rollback) { rollbackError = String(rollback); }
    emit('installation-failed', { message: installationError, stopped, rollbackError,
      retainedPin: !stopped, updateReplaced, managerReplaced, remainingHooks: hooks.length });
    // RPC exports already exist. If rollback is unconfirmed, retain callbacks,
    // hooks and pin and permit only a dispose retry; never claim ready/unloaded.
    return false;
  }
}
if (install()) emit('ready', Object.assign({ module: mod.path, base: mod.base.toString(), enabled: false,
  settings: settingsEnabled, combat: combatEnabled, panelCloseSupported: settingsEnabled,
  ordersPermitted: false,
  note: combatEnabled ? 'Shared settings/combat runtime installed; automatic decisions require current configuration, snapshot and native order eligibility.' : settingsEnabled ? 'Settings mode owns army update and manager update; closing the panel cancels drafts/restores preview. No army orders.' :
    'Select one army so UI updates drain RPC queue. Radius is metadata; provinceIds is the actual set.' }, scope()));
