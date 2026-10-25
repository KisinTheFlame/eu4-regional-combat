/* Staged read-only target probe. Concatenate native_targets.js before this file.
 * Host must verify EXE SHA256 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e.
 * Manager replacement forwards its original ABI, then services a bounded queue.
 * No panel hook, native orders, save writes, forced FOW refresh or guessed freshness.
 * Always await rpc.dispose() before unloading. The script pins itself until cleanup.
 */
'use strict';
const targetProbeModules = Process.enumerateModules().filter(m => {
  const p = m.path.replace(/\\/g, '/').toLowerCase();
  return p.includes('/work/game-stage/') && p.endsWith('/eu4.exe');
});
if (Process.arch !== 'x64' || targetProbeModules.length !== 1) throw Error('Expected one staged x64 EU4 module');
if (typeof createTargetReader !== 'function') throw Error('native_targets.js must precede this probe');
const targetProbeModule = targetProbeModules[0], targetProbeAt = rva => targetProbeModule.base.add(rva);
if (typeof PROBE_CONFIG !== 'undefined' && PROBE_CONFIG.path !== undefined &&
    (typeof PROBE_CONFIG.path !== 'string' ||
     PROBE_CONFIG.path.replace(/\\/g, '/').toLowerCase() !== targetProbeModule.path.replace(/\\/g, '/').toLowerCase()))
  throw Error('Configured executable path mismatch');
for (const [rva, hex] of [
  [0x8137c0, '48 8b c4 88 50 10 55 53 56 57 41 54 41 55 41 56'],
  [0x8275e0, '48 89 5c 24 08 55 56 57 41 54 41 55 41 56 41 57'],
  [0x758430, '48 8b c4 55 53 56 57 41 54 41 55 41 56 41 57 48'],
  [0x5cdc60, '48 89 5c 24 18 55 56 57 48 8b ec 48 81 ec 80 00'],
  [0xa0b150, '48 89 5c 24 10 57 48 83 ec 20 4c 8b 41 28 0f b6']
]) {
  const expected = hex.split(' ').map(x => parseInt(x, 16));
  const actual = new Uint8Array(targetProbeAt(rva).readByteArray(expected.length));
  if (expected.some((b, i) => b !== actual[i])) throw Error('Target probe prefix mismatch ' + rva.toString(16));
}
const targetProbeReader = createTargetReader(targetProbeModule.base);
const targetProbeManagerAddress = targetProbeAt(0x8137c0);
const targetProbeOriginalManager = new NativeFunction(targetProbeManagerAddress, 'void', ['pointer', 'uint8'],
  { abi: 'win64', scheduling: 'cooperative', exceptions: 'propagate' });
const targetProbeQueue = [], targetProbeHooks = [];
let targetProbeStopped = false, targetProbeStopping = false, targetProbePinned = false;
let targetProbeReplaced = false, targetProbePumping = false, targetProbeManagerDepth = 0, targetProbeHookDepth = 0;
let targetProbeRefreshDepth = 0, targetProbeRefreshThread = null, targetProbeLoadDepth = 0, targetProbeUiThread = null;
let targetProbeEpoch = 0, targetProbeRevision = 0, targetProbeSession = 0, targetProbeCertificate = null;
let targetProbeIdentity = null, targetProbeLastError = null, targetProbeInvalidReason = 'No completed native FOW refresh observed';
let targetProbeDisposePromise = null, targetProbeDisposeResolve = null, targetProbeDisposeReject = null;
let targetProbeCleanupScheduled = false;
const targetProbeNonce = String(Process.id) + '/' + String(Date.now());
const targetProbeCounts = { frames: 0, refreshes: 0, setters: 0, days: 0, loads: 0, snapshots: 0 };
const targetProbeEmit = (event, extra = {}) => send(Object.assign({ source: 'rc-targets-probe', event }, extra));
const targetProbeSessionId = () => 'target-probe/' + targetProbeNonce + '/' + targetProbeSession;

function targetProbeReadable(p, size) {
  if (p.isNull() || !Number.isSafeInteger(size) || size <= 0) throw Error('Invalid probe memory span');
  const end = p.add(size);
  if (end.compare(p) < 0) throw Error('Probe memory span overflow');
  for (let cursor = p; cursor.compare(end) < 0;) {
    const range = Process.findRangeByAddress(cursor);
    if (!range || !range.protection.includes('r')) throw Error('Unreadable probe game memory');
    const next = range.base.add(range.size);
    if (next.compare(cursor) <= 0) throw Error('Invalid probe memory range');
    cursor = next.compare(end) < 0 ? next : end;
  }
}
function targetProbeWorld() {
  const world = targetProbeAt(0x233fe78).readPointer(); targetProbeReadable(world, 0x23a7);
  const offset = world.add(0x1e66).readU8() === 7 && world.add(0x1e6f).readU8() !== 0 ? 0x1e68 : 0x1e60;
  const tag = world.add(offset);
  if (!tag.add(7).readU8() || tag.add(6).readU8() === 7 || tag.add(4).readS16() <= 0)
    throw Error('No controllable player identity');
  return { world: world.toString(), player: '0x' + tag.readU64().toString(16),
    day: world.add(0x1dd0).readS32(), dailyUpdating: world.add(0x1e10).readU8(),
    fogEnabled: world.add(0x23a6).readU8() !== 0, manager: world.add(0x1e00).readPointer().toString() };
}
function targetProbeInvalidate(reason) {
  ++targetProbeRevision; targetProbeCertificate = null; targetProbeInvalidReason = reason;
}
function targetProbeCancelQueued(reason) {
  const jobs = targetProbeQueue.splice(0);
  jobs.forEach(job => { clearTimeout(job.timer); job.reject(Error(reason)); });
  return jobs.length;
}
function targetProbeRotateSession(reason) {
  ++targetProbeSession; targetProbeInvalidate(reason); targetProbeCancelQueued('Session changed: ' + reason);
}
function targetProbeObserveIdentity(current) {
  const identity = current.world + '/' + current.player;
  if (targetProbeIdentity !== null && targetProbeIdentity !== identity) targetProbeRotateSession('world/player changed');
  targetProbeIdentity = identity;
}
function targetProbeFow() {
  const current = targetProbeWorld();
  const c = targetProbeCertificate;
  if (c && (current.world !== c.world || current.player !== c.player || current.day !== c.day || current.fogEnabled !== c.fogEnabled))
    targetProbeInvalidate('world/player/day/FOW mode no longer matches completed refresh');
  if (!targetProbeCertificate || targetProbeLoadDepth || targetProbeRefreshDepth || targetProbeStopping ||
      targetProbeUiThread === null || targetProbeCertificate.tid !== targetProbeUiThread) {
    return { confirmed: false, fresh: false, inProgress: targetProbeRefreshDepth > 0,
      epoch: targetProbeEpoch, revision: targetProbeRevision, sessionId: targetProbeSessionId(),
      reason: targetProbeInvalidReason };
  }
  return Object.assign({}, targetProbeCertificate);
}
function targetProbeError(where, error) {
  targetProbeLastError = { where, message: String(error) };
  targetProbeEmit('error', targetProbeLastError);
}
function targetProbeEnterHook() { ++targetProbeHookDepth; }
function targetProbeLeaveHook() {
  --targetProbeHookDepth;
  if (targetProbeHookDepth < 0) { targetProbeHookDepth = 0; targetProbeInvalidate('Hook depth underflow'); }
  targetProbeMaybeCleanup();
}
function targetProbeMaybeCleanup() {
  if (!targetProbeStopping || targetProbeStopped || targetProbeCleanupScheduled ||
      targetProbeManagerDepth || targetProbeHookDepth || targetProbePumping) return;
  targetProbeCleanupScheduled = true;
  setImmediate(() => {
    targetProbeCleanupScheduled = false;
    if (targetProbeManagerDepth || targetProbeHookDepth || targetProbePumping) return;
    try {
      if (targetProbeReplaced) { Interceptor.revert(targetProbeManagerAddress); targetProbeReplaced = false; }
      while (targetProbeHooks.length) { targetProbeHooks[targetProbeHooks.length - 1].detach(); targetProbeHooks.pop(); }
      Interceptor.flush();
      // This runs after every native callback returned, with all interception
      // removed and flushed. Never unpin a partially cleaned-up script.
      if (targetProbePinned) { Script.unpin(); targetProbePinned = false; }
      targetProbeStopped = true;
      const result = { stopped: true, replacementRestored: !targetProbeReplaced, hooksRemaining: 0, pinned: false };
      targetProbeEmit('disposed', result);
      if (targetProbeDisposeResolve) targetProbeDisposeResolve(result);
    } catch (e) {
      targetProbeError('cleanup', e);
      if (targetProbeDisposeReject) targetProbeDisposeReject(Error('Cleanup failed; script remains pinned: ' + String(e)));
      targetProbeDisposePromise = null; targetProbeDisposeResolve = null; targetProbeDisposeReject = null;
    }
  });
}
function targetProbeRun(job, tid) {
  const current = targetProbeWorld();
  if (current.dailyUpdating || targetProbeLoadDepth) throw Error('Snapshot boundary is not stable');
  if (current.world !== job.request.world || job.sessionId !== targetProbeSessionId()) throw Error('Snapshot world/session changed');
  const army = ptr(job.request.army); targetProbeReadable(army, 0x240);
  if (!army.readPointer().equals(targetProbeAt(0x1c42540)) ||
      '0x' + army.add(0x20).readU64().toString(16) !== job.request.armyId) throw Error('Supplied army reference no longer matches');
  const fow = targetProbeFow();
  ++targetProbeCounts.snapshots;
  return targetProbeReader.read({ army, uiThreadId: tid, sessionId: targetProbeSessionId(),
    fow, getFowState: targetProbeFow });
}
const targetProbeManagerReplacement = new NativeCallback(function(manager, flag) {
  ++targetProbeManagerDepth;
  let forwardingOriginal = true;
  try {
    // Exactly the recovered ABI, and always before our own work.
    targetProbeOriginalManager(manager, flag);
    forwardingOriginal = false;
    if (targetProbeStopped || targetProbeStopping || targetProbePumping || targetProbeManagerDepth !== 1) return;
    const current = targetProbeWorld();
    if (current.dailyUpdating || targetProbeLoadDepth) return;
    targetProbeReadable(manager, 8);
    if (current.manager !== manager.toString() || !manager.readPointer().equals(targetProbeAt(0x1cb8460)))
      throw Error('Manager argument/world/vtable mismatch');
    const tid = Process.getCurrentThreadId();
    if (targetProbeUiThread !== null && targetProbeUiThread !== tid) throw Error('Manager thread changed');
    targetProbeUiThread = tid; ++targetProbeCounts.frames;
    targetProbeObserveIdentity(current);
    if (targetProbeCertificate && targetProbeCertificate.day !== current.day) targetProbeInvalidate('day changed without completed FOW refresh');
    if (!targetProbeQueue.length) return;
    targetProbePumping = true;
    const job = targetProbeQueue.shift(); clearTimeout(job.timer);
    try { job.resolve(targetProbeRun(job, tid)); }
    catch (e) { job.reject(Error(String(e))); }
    finally { targetProbePumping = false; }
  } catch (e) {
    if (forwardingOriginal) throw e;
    targetProbeInvalidate('manager boundary error'); targetProbeCancelQueued('Manager boundary error: ' + String(e));
    // Avoid an unbounded identical error stream on every native frame.
    if (!targetProbeLastError || targetProbeLastError.message !== String(e)) targetProbeError('manager', e);
  } finally { --targetProbeManagerDepth; targetProbeMaybeCleanup(); }
}, 'void', ['pointer', 'uint8'], 'win64');

try {
  Script.pin(); targetProbePinned = true;
  targetProbeHooks.push(Interceptor.attach(targetProbeAt(0x8275e0), {
    onEnter() {
      targetProbeEnterHook(); this.outer = targetProbeRefreshDepth++ === 0;
      if (!this.outer) {
        if (Process.getCurrentThreadId() !== targetProbeRefreshThread) targetProbeInvalidate('Concurrent FOW refresh threads');
        return;
      }
      ++targetProbeCounts.refreshes; targetProbeInvalidate('native FOW refresh in progress');
      this.revision = targetProbeRevision; this.session = targetProbeSession; this.tid = Process.getCurrentThreadId();
      targetProbeRefreshThread = this.tid;
      try { this.before = targetProbeWorld(); targetProbeObserveIdentity(this.before); this.session = targetProbeSession; this.revision = targetProbeRevision; }
      catch (e) { this.before = null; targetProbeError('fow-enter', e); }
    },
    onLeave() {
      try {
        --targetProbeRefreshDepth;
        if (this.outer && !targetProbeStopping) {
          const after = targetProbeWorld();
          if (!this.before || targetProbeRefreshDepth || targetProbeLoadDepth || this.session !== targetProbeSession ||
              this.revision !== targetProbeRevision || after.world !== this.before.world || after.player !== this.before.player ||
              after.day !== this.before.day || after.fogEnabled !== this.before.fogEnabled) targetProbeInvalidate('FOW refresh identity/session changed');
          else {
            targetProbeCertificate = { source: 'native-0x8275e0-onLeave', confirmed: true, fresh: true, inProgress: false,
              epoch: ++targetProbeEpoch, revision: targetProbeRevision, sessionId: targetProbeSessionId(),
              world: after.world, player: after.player, day: after.day, fogEnabled: after.fogEnabled, tid: this.tid };
            targetProbeInvalidReason = null;
            if (targetProbeEpoch <= 8) targetProbeEmit('fow-complete', { fow: Object.assign({}, targetProbeCertificate), dailyUpdating: after.dailyUpdating });
          }
        }
      } catch (e) { targetProbeInvalidate('FOW leave failed'); targetProbeError('fow-leave', e); }
      finally { if (this.outer) targetProbeRefreshThread = null; targetProbeLeaveHook(); }
    }
  }));
  targetProbeHooks.push(Interceptor.attach(targetProbeAt(0xa0b150), {
    onEnter() {
      targetProbeEnterHook(); ++targetProbeCounts.setters;
      if (!targetProbeRefreshDepth || Process.getCurrentThreadId() !== targetProbeRefreshThread)
        targetProbeInvalidate('FOW setter outside this thread\'s completed refresh');
    }, onLeave() { targetProbeLeaveHook(); }
  }));
  targetProbeHooks.push(Interceptor.attach(targetProbeAt(0x758430), {
    onEnter() { targetProbeEnterHook(); ++targetProbeCounts.days; targetProbeInvalidate('world daily update started'); },
    onLeave() { targetProbeLeaveHook(); }
  }));
  targetProbeHooks.push(Interceptor.attach(targetProbeAt(0x5cdc60), {
    onEnter() {
      targetProbeEnterHook(); ++targetProbeLoadDepth; ++targetProbeCounts.loads;
      targetProbeRotateSession('native load entered');
      targetProbeEmit('session-invalidated', { sessionId: targetProbeSessionId(), reason: 'load-enter' });
    },
    onLeave() {
      try { --targetProbeLoadDepth; targetProbeInvalidate('load returned; await fresh post-load FOW'); }
      finally { targetProbeLeaveHook(); }
    }
  }));
  Interceptor.replace(targetProbeManagerAddress, targetProbeManagerReplacement); targetProbeReplaced = true;
  Interceptor.flush();
} catch (e) {
  // All addresses were preflighted before pinning. Roll back partial install.
  if (targetProbeReplaced) { Interceptor.revert(targetProbeManagerAddress); targetProbeReplaced = false; }
  targetProbeHooks.forEach(h => h.detach()); targetProbeHooks.length = 0; Interceptor.flush();
  if (targetProbePinned) { Script.unpin(); targetProbePinned = false; }
  throw e;
}

rpc.exports = {
  snapshot(request) {
    if (targetProbeStopping || targetProbeStopped) return Promise.reject(Error('Target probe is stopping/stopped'));
    if (targetProbePumping || targetProbeQueue.length) return Promise.reject(Error('Target snapshot already pending'));
    if (!request || !['army', 'armyId', 'world'].every(k => typeof request[k] === 'string' && /^0x[0-9a-fA-F]{1,16}$/.test(request[k])) ||
        ['army', 'armyId', 'world'].some(k => uint64(request[k]).toString() === '0'))
      return Promise.reject(Error('Expected nonzero hexadecimal army, armyId and world references'));
    const captured = Object.fromEntries(['army', 'armyId', 'world'].map(k => [k, '0x' + uint64(request[k]).toString(16)]));
    return new Promise((resolve, reject) => {
      const job = { request: captured, sessionId: targetProbeSessionId(), resolve, reject, timer: null };
      job.timer = setTimeout(() => {
        const index = targetProbeQueue.indexOf(job);
        if (index >= 0) { targetProbeQueue.splice(index, 1); reject(Error('No stable manager frame before snapshot queue timeout')); }
      }, 10000);
      targetProbeQueue.push(job);
    });
  },
  status() {
    let currentWorld, fow;
    try { currentWorld = targetProbeWorld(); fow = targetProbeFow(); }
    catch (e) { currentWorld = { error: String(e) }; fow = { confirmed: false, fresh: false, reason: 'world unavailable' }; }
    return { stopped: targetProbeStopped, stopping: targetProbeStopping, pinned: targetProbePinned,
      replacementActive: targetProbeReplaced, hooks: targetProbeHooks.length, uiThread: targetProbeUiThread,
      activeNativeCallbacks: targetProbeManagerDepth + targetProbeHookDepth, activeSnapshot: targetProbePumping,
      pending: targetProbeQueue.length, epoch: targetProbeEpoch, revision: targetProbeRevision,
      sessionId: targetProbeSessionId(), fow, currentWorld, counts: Object.assign({}, targetProbeCounts), lastError: targetProbeLastError };
  },
  cancelpending() { return { cancelled: targetProbeCancelQueued('Cancelled by host'), activeSnapshot: targetProbePumping }; },
  dispose() {
    if (targetProbeStopped) return { stopped: true, replacementRestored: true, hooksRemaining: 0, pinned: false };
    if (targetProbeDisposePromise) return targetProbeDisposePromise;
    targetProbeStopping = true; targetProbeInvalidate('probe disposing'); targetProbeCancelQueued('Probe disposing');
    targetProbeDisposePromise = new Promise((resolve, reject) => { targetProbeDisposeResolve = resolve; targetProbeDisposeReject = reject; });
    targetProbeMaybeCleanup(); return targetProbeDisposePromise;
  }
};
targetProbeEmit('ready', { module: targetProbeModule.path, base: targetProbeModule.base.toString(), pinned: true,
  sessionId: targetProbeSessionId(), note: 'Await a natural completed FOW refresh; snapshot runs after the original manager frame. No orders.' });
