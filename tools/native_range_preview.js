/* Restricted staged-game map-color prototype; no army/task/window writes.
 * SHA256 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e.
 * RPC enable(config?), disable(), status(), dispose(). Enable starts OFF.
 * Native calls run only from the army-panel UI update replacement, never the RPC thread.
 */
'use strict';
const modules = Process.enumerateModules().filter(m => {
  const path = m.path.replace(/\\/g, '/').toLowerCase();
  return path.includes('/work/game-stage/') && path.endsWith('/eu4.exe');
});
if (Process.arch !== 'x64' || modules.length !== 1) throw Error('Ambiguous staged EXE');
const mod = modules[0], at = rva => mod.base.add(rva);
const signatures = [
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
const originalUpdate = new NativeFunction(updateAddress, 'void', ['pointer', 'uint8']);
const emit = (event, details = {}) => send(Object.assign({ source: 'rc-preview', event }, details));
const hooks = [], frames = new Map(), queue = [];
let enabled = false, stopped = false, pumping = false, saved = null, ticket = null;
let uiThread = null, renderThread = null, generation = 0, lastError = null;
let applied = 0, restorationSuccessful = null, geographyReader = null;
let config = Object.freeze({ centerProvinceId: 149, provinceIds: Object.freeze([149, 151]), radius: null });
const COLOR = [255, 75, 20, 255];
const CENTER_COLOR = [0, 200, 255, 255]; // BGRA gold distinguishes the fixed center.
Script.pin();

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
  if (lastError !== where + ':' + message) emit('error', { where, message, generation });
  lastError = where + ':' + message;
}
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
  if (job.kind === 'geography') {
    if (typeof createGeographyReader !== 'function') throw Error('Geography helper is not loaded');
    if (!geographyReader) geographyReader = createGeographyReader(mod.base);
    return geographyReader.read({panel, uiThreadId: uiThread});
  }
  if (job.kind === 'enable') {
    configure(job.value);
    const m = manager();
    if (!saved) saved = { manager: m, mode: getMode(m) };
    if (!m.equals(saved.manager)) throw Error('Cannot reuse preview after manager replacement');
    enabled = true; generation++; applied = 0; lastError = null; restorationSuccessful = null;
    try {
      const proof = refresh(m, 12, getMode(m) === 12 ? 1 : 0);
      if (!proof.applied) throw Error('Preview did not apply in the requested refresh');
      const result = Object.assign({ enabled: true, generation, savedMode: saved.mode, tid: uiThread }, scope());
      emit('enabled', result); return result;
    } catch (e) {
      try { disable('enable-failed'); } catch (restoreError) { error('restore-after-enable-failure', restoreError); }
      throw e;
    }
  }
  const result = disable(job.kind);
  if (job.kind === 'dispose') {
    stopped = true; Interceptor.revert(updateAddress); hooks.forEach(h => h.detach());
    emit('disposed', Object.assign({ stopped: true }, result));
    setImmediate(() => Script.unpin());
  }
  return Object.assign({ stopped }, result);
}
const updateReplacement = new NativeCallback(function (panel, updateFlag) {
  // Forward the exact recovered native ABI before processing our pending action.
  originalUpdate(panel, updateFlag);
  if (stopped || pumping || !queue.length) return;
  const tid = Process.getCurrentThreadId();
  if (uiThread !== null && uiThread !== tid) { error('UI-thread', 'UI update thread changed'); return; }
  uiThread = tid; pumping = true;
  const job = queue.shift();
  try { job.resolve(run(job, panel)); }
  catch (e) { error(job.kind, e); job.reject(new Error(String(e))); }
  finally { pumping = false; }
}, 'void', ['pointer', 'uint8']);
Interceptor.replace(updateAddress, updateReplacement);
function enqueue(kind, value) {
  if (stopped) return Promise.reject(Error('Preview disposed'));
  if (queue.length || pumping) return Promise.reject(Error('Another preview operation is pending'));
  return new Promise((resolve, reject) => queue.push({ kind, value, resolve, reject }));
}
rpc.exports = {
  geography() { return enqueue('geography'); },
  enable(value) { return enqueue('enable', value); },
  disable() { return enqueue('disable'); },
  dispose() { return stopped ? { stopped, restorationSuccessful } : enqueue('dispose'); },
  cancelpending() {
    if (pumping) return { cancelled: false, reason: 'native-operation-active' };
    const jobs = queue.splice(0);
    jobs.forEach(job => job.reject(Error('Pending preview operation cancelled by host')));
    return { cancelled: true, count: jobs.length, enabled };
  },
  status() { return Object.assign({ enabled, stopped, generation, uiThread, renderThread, pending: queue.length,
    activeOperation: pumping, savedMode: saved ? saved.mode : null, applied, restorationSuccessful, lastError }, scope()); }
};
emit('ready', Object.assign({ module: mod.path, base: mod.base.toString(), enabled: false,
  note: 'Select one army so UI updates drain RPC queue. Radius is metadata; provinceIds is the actual set.' }, scope()));
