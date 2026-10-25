/* Passive staged save trace. Host verifies approved SHA256 before loading:
 * 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e.
 * No filesystem access/native calls/replacement. Observations are NOT completed
 * sidecar-save events. Always await dispose().stopped before unloading.
 */
(function () {
  'use strict';
  const modules = Process.enumerateModules().filter(m => {
    const path = m.path.replace(/\\/g, '/').toLowerCase();
    return path.includes('/work/game-stage/') && path.endsWith('/eu4.exe');
  });
  if (Process.arch !== 'x64' || modules.length !== 1) throw Error('Expected one staged x64 EU4');
  const module = modules[0], at = n => module.base.add(n);
  if (typeof PROBE_CONFIG !== 'undefined' && PROBE_CONFIG.path !== undefined &&
      (typeof PROBE_CONFIG.path !== 'string' || PROBE_CONFIG.path.replace(/\\/g, '/').toLowerCase() !== module.path.replace(/\\/g, '/').toLowerCase()))
    throw Error('Configured executable path mismatch');
  const entries = [
    [0x5cbde0, '48 89 5c 24 10 57 48 83 ec 20 48 8b f9 e8 be 49'],
    [0x5c6500, '48 89 5c 24 10 48 89 74 24 18 57 41 54 41 55 41'],
    [0x5c7ac0, '48 89 5c 24 18 48 89 74 24 20 57 41 54 41 55 41'],
    [0x1715bb0, '48 89 5c 24 08 48 89 74 24 10 48 89 7c 24 20 55']
  ];
  for (const [rva, hex] of entries) {
    const expected = hex.split(' ').map(x => parseInt(x, 16));
    const actual = new Uint8Array(at(rva).readByteArray(expected.length));
    if (actual.length !== expected.length || expected.some((x, i) => x !== actual[i])) throw Error('Save observer prefix mismatch ' + rva.toString(16));
  }
  const hooks = [], stacks = new Map();
  const caps = { dispatches: 32, localCalls: 64, finalMoves: 64 };
  const counts = { dispatches: 0, localCalls: 0, finalMoves: 0, suppressedMoves: 0, emitted: 0 };
  let sequence = 0, active = 0, stopping = false, stopped = false, pinned = false, installed = false;
  let lastError = null, disposal = null, resolveDispose = null, rejectDispose = null, scheduled = false;
  function emit(event, data = {}) {
    try { send(Object.assign({ source: 'rc-native-save-observer', event, production_completed: false }, data)); ++counts.emitted; }
    catch (error) { lastError = 'Sink: ' + String(error); }
  }
  function safe(fn) { try { return fn(); } catch (error) { return { error: String(error) }; } }
  function readable(p, size) {
    if (p.isNull() || !Number.isSafeInteger(size) || size < 0 || size > 65536) throw Error('Invalid read span');
    if (size === 0) return;
    const end = p.add(size); if (end.compare(p) <= 0) throw Error('Read span overflow');
    for (let cursor = p; cursor.compare(end) < 0;) {
      const range = Process.findRangeByAddress(cursor);
      if (!range || !range.protection.includes('r')) throw Error('Unreadable save data');
      const next = range.base.add(range.size); if (next.compare(cursor) <= 0) throw Error('Invalid region');
      cursor = next.compare(end) < 0 ? next : end;
    }
  }
  function engineString(p) {
    readable(p, 0x20);
    const length = Number(p.add(0x10).readU64().toString()), capacity = Number(p.add(0x18).readU64().toString());
    if (!Number.isSafeInteger(length) || !Number.isSafeInteger(capacity) || length < 0 || length > 4096 || capacity < length || capacity > 1048576)
      throw Error('Engine string bounds rejected');
    const data = capacity <= 15 ? p : p.readPointer();
    if (capacity <= 15 && length > 15) throw Error('Invalid inline string');
    readable(data, length + 1);
    if (data.add(length).readU8() !== 0) throw Error('Engine string lacks terminator');
    return { text: length === 0 ? '' : data.readUtf8String(length), length, capacity, storage: capacity <= 15 ? 'inline' : 'heap' };
  }
  function cstring(p) {
    // NUL-terminated UTF8 ABI, bounded without assuming a 4096-byte mapped span.
    let length = 0;
    while (length < 4096) {
      const current = p.add(length); readable(current, 1);
      const range = Process.findRangeByAddress(current);
      const available = Number(range.base.add(range.size).sub(current).toString());
      const size = Math.min(256, 4096 - length, available);
      const bytes = new Uint8Array(current.readByteArray(size));
      const nul = bytes.indexOf(0);
      if (nul >= 0) return length + nul === 0 ? '' : p.readUtf8String(length + nul);
      length += size;
    }
    throw Error('UTF8 path exceeds bounded terminator search');
  }
  function world() {
    readable(at(0x233fe78), 8); const w = at(0x233fe78).readPointer();
    readable(w.add(0x1dd0), 4); readable(w.add(0x1e10), 1);
    return { pointer: w.toString(), day: w.add(0x1dd0).readS32(), dailyUpdating: w.add(0x1e10).readU8() };
  }
  function request(p) {
    return { pointer: p.toString(), name: safe(() => engineString(p)),
      flags20to26: safe(() => { readable(p.add(0x20), 7); return Array.from(new Uint8Array(p.add(0x20).readByteArray(7))); }),
      errorNotification40: safe(() => { readable(p.add(0x40), 1); return p.add(0x40).readU8(); }),
      pathComponents: 'not decoded: vector element ABI not yet verified' };
  }
  function rva(p) { return p.compare(module.base) >= 0 && p.compare(module.base.add(module.size)) < 0 ? p.sub(module.base).toString() : p.toString(); }
  function chain(tid) { let stack = stacks.get(tid); if (!stack) { stack = []; stacks.set(tid, stack); } return stack; }
  function leaveRecord(record) {
    const stack = stacks.get(record.tid);
    if (!stack || stack.at(-1) !== record) {
      lastError = 'Save trace nesting mismatch';
      if (stack) stack.length = 0;
    } else stack.pop();
    if (stack && stack.length === 0) stacks.delete(record.tid);
  }
  function cleanup() {
    if (!stopping || stopped || active !== 0 || scheduled || !disposal) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false; if (active !== 0 || stopped) return;
      try {
        while (hooks.length) { hooks.at(-1).detach(); hooks.pop(); }
        Interceptor.flush();
        if (pinned) { Script.unpin(); pinned = false; }
        stopped = true; resolveDispose({ stopped: true, pinned: false, hooksRemaining: 0 });
      } catch (error) {
        lastError = 'Cleanup: ' + String(error);
        const reject = rejectDispose; disposal = null; resolveDispose = null; rejectDispose = null;
        reject(Error(lastError)); // Keep pin and remaining listeners for a retry.
      }
    });
  }
  function dispose() {
    if (stopped) return Promise.resolve({ stopped: true, pinned: false, hooksRemaining: 0 });
    if (disposal) return disposal;
    stopping = true;
    disposal = new Promise((resolve, reject) => { resolveDispose = resolve; rejectDispose = reject; });
    cleanup(); return disposal;
  }
  rpc.exports = {
    status() { return { installed, stopping, stopped, pinned, activeNativeInvocations: active,
      hooksRemaining: hooks.length, counts: Object.assign({}, counts), caps, lastError,
      verifiedLocalSaveCompletedAvailable: false }; }, dispose
  };
  function addSaveHook(address, kind, countKey) {
    hooks.push(Interceptor.attach(at(address), {
      onEnter(args) {
        ++active;
        try {
          const tid = Process.getCurrentThreadId(), stack = chain(tid);
          const dispatch = [...stack].reverse().find(x => x.kind === 'dispatch');
          const record = { id: ++sequence, kind, tid, request: args[0].toString(), dispatchId: dispatch ? dispatch.id : null,
            log: ++counts[countKey] <= caps[countKey] && !stopping };
          if (kind === 'dispatch') record.dispatchId = record.id;
          record.requestMatchesDispatcher = kind === 'dispatch' || !!dispatch && dispatch.request === record.request;
          this.saveRecord = record; stack.push(record);
          if (record.log) emit('save-' + kind + '-enter', Object.assign({}, record, {
            caller: rva(this.returnAddress), request: request(args[0]), world: safe(world) }));
        } catch (error) { lastError = 'Save entry: ' + String(error); }
      },
      onLeave(retval) {
        try {
          const record = this.saveRecord;
          if (record) {
            if (record.log && !stopping) emit('save-' + kind + '-leave', Object.assign({}, record, {
              reportedResult32: retval.toInt32(), world: safe(world), resultIsFinalMoveProof: false }));
            leaveRecord(record);
          }
        } catch (error) { lastError = 'Save leave: ' + String(error); }
        finally { --active; cleanup(); }
      }
    }));
  }
  Script.pin(); pinned = true;
  try {
    addSaveHook(0x5cbde0, 'dispatch', 'dispatches');
    addSaveHook(0x5c6500, 'normal', 'localCalls');
    addSaveHook(0x5c7ac0, 'ironman', 'localCalls');
    hooks.push(Interceptor.attach(at(0x1715bb0), {
      onEnter(args) {
        ++active;
        try {
          const normal = this.returnAddress.equals(at(0x5c788d)), ironman = this.returnAddress.equals(at(0x5c88f4));
          if (!normal && !ironman) { ++counts.suppressedMoves; return; }
          const tid = Process.getCurrentThreadId(), stack = stacks.get(tid) || [];
          const local = [...stack].reverse().find(x => x.kind === 'normal' || x.kind === 'ironman');
          const dispatch = [...stack].reverse().find(x => x.kind === 'dispatch');
          const kind = normal ? 'normal' : 'ironman';
          const record = { id: ++sequence, tid, kind, caller: rva(this.returnAddress),
            dispatchId: dispatch ? dispatch.id : null, localCallId: local ? local.id : null,
            correlated: !!local && local.kind === kind && !!dispatch && local.dispatchId === dispatch.id && local.requestMatchesDispatcher,
            sourcePointer: args[0].toString(), destinationPointer: args[1].toString(),
            log: ++counts.finalMoves <= caps.finalMoves && !stopping };
          this.moveRecord = record;
          if (record.log) {
            record.sourceVirtualUtf8 = safe(() => cstring(args[0])); record.destinationVirtualUtf8 = safe(() => cstring(args[1]));
            emit('final-move-enter', Object.assign({}, record, { pathKind: 'original-helper-virtual-UTF8', world: safe(world) }));
          }
        } catch (error) { lastError = 'Move entry: ' + String(error); }
      },
      onLeave(retval) {
        try {
          const record = this.moveRecord;
          if (record && record.log && !stopping) emit('final-move-leave', Object.assign({}, record, {
            helperSuccessAL: (retval.toUInt32() & 255) !== 0, resultLowByte: retval.toUInt32() & 255,
            absoluteSlotVerified: false, writerCloseVerified: false, snapshotBindingVerified: false, world: safe(world) }));
        } catch (error) { lastError = 'Move leave: ' + String(error); }
        finally { --active; cleanup(); }
      }
    }));
    Interceptor.flush(); installed = true;
    emit('ready', { module: module.path, base: module.base.toString(), caps, pinned,
      note: 'Passive virtual-path evidence only; no verified-local-save-completed events.' });
  } catch (error) {
    lastError = 'Install: ' + String(error); emit('install-failed', { error: lastError });
    dispose().catch(e => emit('cleanup-failed', { error: String(e), pinned }));
  }
})();
