/* Passive, composable load/session observer for the approved unrestricted EXE.
 * Host must verify SHA256 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e.
 * This deliberately has NO verified-local-save-completed capability: exact local
 * path, close success and immutable configuration capture are not yet proven.
 * No RPC globals, native calls, replacement, filesystem access or auto-install.
 */
'use strict';
function createNativeSaveEvents(base, options) {
  if (Process.arch !== 'x64' || !options || typeof options.emit !== 'function' ||
      typeof options.sessionPrefix !== 'string' || !options.sessionPrefix.length || options.sessionPrefix.length > 128)
    throw Error('Save events require x64, an event sink and a host-unique sessionPrefix');
  const at = rva => base.add(rva);
  const expected = '48 89 5c 24 18 55 56 57 48 8b ec 48 81 ec 80 00'.split(' ').map(x => parseInt(x, 16));
  const bytes = new Uint8Array(at(0x5cdc60).readByteArray(expected.length));
  if (bytes.length !== expected.length || expected.some((v, i) => bytes[i] !== v)) throw Error('Load observer prefix mismatch');
  let hook = null, pinned = false, started = false, stopping = false, stopped = false;
  let active = 0, epoch = 0, completed = 0, lastError = null, scheduled = false;
  let disposal = null, resolveDispose = null, rejectDispose = null;
  const sessionId = () => options.sessionPrefix + '/load/' + epoch;
  const capabilities = Object.freeze({ session_load_success: true, verified_local_save_completed: false,
    exact_loaded_slot: false, loaded_content_digest: false, restore_ready: false });
  function readable(p, size) {
    if (p.isNull()) throw Error('Null load memory');
    const end = p.add(size);
    if (end.compare(p) <= 0) throw Error('Load memory overflow');
    for (let cursor = p; cursor.compare(end) < 0;) {
      const region = Process.findRangeByAddress(cursor);
      if (!region || !region.protection.includes('r')) throw Error('Unreadable load memory');
      const next = region.base.add(region.size);
      if (next.compare(cursor) <= 0) throw Error('Invalid load memory region');
      cursor = next.compare(end) < 0 ? next : end;
    }
  }
  function emit(event, record, extra = {}) {
    try {
      options.emit(Object.assign({ source: 'rc-native-save-events', event,
        session_id: record.session, load_epoch: record.epoch, thread_id: record.tid,
        world: record.world ? record.world.toString() : null,
        save_path: null, loaded_content_sha256: null, restore_ready: false, orders_permitted: false }, extra));
    } catch (error) { lastError = 'Event sink: ' + String(error); }
  }
  function scheduleCleanup() {
    if (!stopping || stopped || active !== 0 || scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (active !== 0 || stopped) return;
      try {
        if (hook) { hook.detach(); hook = null; }
        Interceptor.flush();
        if (pinned) { Script.unpin(); pinned = false; }
        stopped = true;
        resolveDispose({ stopped: true });
      } catch (error) {
        lastError = 'Cleanup: ' + String(error);
        const reject = rejectDispose;
        disposal = null; resolveDispose = null; rejectDispose = null;
        reject(Error(lastError)); // Remain pinned; caller may retry dispose.
      }
    });
  }
  function start() {
    if (stopping || stopped) throw Error('Load observer is stopping or stopped');
    if (started) return status();
    Script.pin(); pinned = true;
    try {
      hook = Interceptor.attach(at(0x5cdc60), {
        onEnter(args) {
          // Rotate before dereferencing any load arguments, including failed loads.
          ++active; ++epoch;
          const record = { epoch, session: sessionId(), tid: Process.getCurrentThreadId(),
            world: null, success: null, error: null, overlap: active !== 1 };
          this.rcSaveLoadRecord = record;
          try {
            record.world = ptr(args[2]); record.success = ptr(args[1]);
            readable(record.success, 1); readable(record.world.add(0x1dd0), 4);
          } catch (error) { record.error = String(error); lastError = record.error; }
          if (!stopping) emit('session-load-start', record, { invalidates_previous_session: true });
        },
        onLeave(retval) {
          const record = this.rcSaveLoadRecord;
          try {
            if (!record || stopping) return;
            if (record.error) throw Error(record.error);
            if (record.overlap || active !== 1 || record.epoch !== epoch) throw Error('Overlapping or superseded load');
            if (Process.getCurrentThreadId() !== record.tid) throw Error('Load return thread mismatch');
            if (!retval.equals(record.success)) throw Error('Load returned a different success pointer');
            readable(record.success, 1);
            if (record.success.readU8() !== 1) throw Error('Native load did not report success');
            readable(at(0x233fe78), 8);
            if (!at(0x233fe78).readPointer().equals(record.world)) throw Error('Loaded world is not current');
            readable(record.world.add(0x1e10), 1); readable(record.world.add(0x1dd0), 4);
            if (record.world.add(0x1e10).readU8() !== 0) throw Error('World daily update is active');
            ++completed;
            emit('session-load-success', record, { day: record.world.add(0x1dd0).readS32(),
              evidence: 'native-0x5cdc60-returned-original-success-pointer-with-byte-1',
              ui_ready: false, fow_ready: false, auxiliary_thread_join_verified: false });
          } catch (error) {
            lastError = String(error);
            if (record && !stopping) emit('session-load-failed', record, { reason: lastError });
          } finally {
            --active;
            scheduleCleanup();
          }
        }
      });
      started = true;
    } catch (error) {
      // attach failed before a listener was returned; no callback can reference us.
      Script.unpin(); pinned = false;
      throw error;
    }
    return status();
  }
  function status() {
    return { started, stopping, stopped, active_loads: active, session_id: sessionId(),
      load_epoch: epoch, completed_loads: completed, capabilities, last_error: lastError };
  }
  function dispose() {
    if (stopped) return Promise.resolve({ stopped: true });
    if (disposal) return disposal;
    stopping = true;
    disposal = new Promise((resolve, reject) => { resolveDispose = resolve; rejectDispose = reject; });
    scheduleCleanup();
    return disposal;
  }
  return Object.freeze({ start, status, dispose });
}
