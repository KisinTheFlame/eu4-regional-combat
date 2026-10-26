/* Composable combat coordinator. The preview owns the only manager/UI pump,
 * RPC queue, and script pin. This module only hooks observed native boundaries.
 * SHA256 is verified by the attaching host; exact module path is mandatory.
 * No command crosses the RPC boundary without a fresh on-thread token check.
 */
function createCombatRuntime(module, options) {
  'use strict';
  const at = n => module.base.add(n), hooks = [], configs = new Map(), pending = new Map();
  const emit = (event, extra = {}) => options.emit(Object.assign({ source: 'rc-combat', event }, extra));
  if (!options || typeof options.emit !== 'function' || typeof options.disableSettings !== 'function') throw Error('Combat callbacks required');
  const snapshotReader = createNativeSnapshot(module, { verifiedModulePath: module.path });
  const orders = createNativeOrders(module, { verifiedModulePath: module.path });
  let stopped = false, uiThread = null, hookDepth = 0, ownMutation = 0, busy = false, boundaryFailed = null;
  let loadDepth = 0, refreshDepth = 0, refreshThread = null, certificate = null, epoch = 0, fowRevision = 0;
  let session = 0, serial = 0, generation = 0, worldIdentity = null, lastDay = null;
  const nonce = String(Process.id) + '/' + Date.now(), singlePlayerConfirmed = options.singlePlayerConfirmed === true;
  const sessionId = () => 'regional-combat/' + nonce + '/' + session;
  const id = value => uint64(value).toString();
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function world() {
    const w = at(0x233fe78).readPointer();
    if (w.isNull()) throw Error('No world');
    const offset = w.add(0x1e66).readU8() === 7 && w.add(0x1e6f).readU8() !== 0 ? 0x1e68 : 0x1e60;
    if (!w.add(offset + 7).readU8() || w.add(offset + 6).readU8() === 7 || w.add(offset + 4).readS16() <= 0) throw Error('No controllable player');
    return { world: w.toString(), player: '0x' + w.add(offset).readU64().toString(16), day: w.add(0x1dd0).readS32(),
      dailyUpdating: w.add(0x1e10).readU8(), fogEnabled: w.add(0x23a6).readU8() !== 0 };
  }
  function invalidateFow() { ++fowRevision; certificate = null; }
  function fow() {
    const w = world(), c = certificate;
    if (c && (c.world !== w.world || c.player !== w.player || c.day !== w.day || c.fogEnabled !== w.fogEnabled)) invalidateFow();
    return certificate && !refreshDepth && !loadDepth && certificate.tid === uiThread ? { ...certificate } :
      { confirmed: false, fresh: false, inProgress: refreshDepth > 0, epoch, revision: fowRevision, sessionId: sessionId() };
  }
  function publicConfig(c) {
    return { army: c.army, armyId: c.armyId, armyGeneration: c.armyGeneration, enabled: c.enabled,
      revision: c.revision, manualEpoch: c.manualEpoch, centerProvinceId: c.centerProvinceId, radius: c.radius, stopPending: c.stopPending === true };
  }
  function disable(armyId, reason) {
    const c = configs.get(id(armyId)); if (!c || (!c.enabled && !c.stopPending)) return { disabled: false };
    c.enabled = false; c.revision++; c.lastDue = null;
    c.stopPending = reason === 'button-off';
    pending.delete(c.armyId);
    if (!c.stopPending) { c.manualEpoch++; orders.revoke(c.armyId, reason); }
    // This callback updates JavaScript state only. Native GUI painting stays in its pump.
    options.disableSettings(c.army, c.armyId, reason);
    emit('combat-disabled', { ...publicConfig(c), reason, sessionId: sessionId() });
    return { disabled: true, config: publicConfig(c) };
  }
  function rotate(reason) {
    for (const c of configs.values()) disable(c.armyId, reason);
    configs.clear(); pending.clear(); session++; invalidateFow(); worldIdentity = null;
    if (typeof options.clearSettings === 'function') options.clearSettings(reason);
    emit('combat-session-invalidated', { reason, sessionId: sessionId() });
  }
  function checkThread() {
    if (stopped || boundaryFailed || busy || uiThread === null || Process.getCurrentThreadId() !== uiThread || loadDepth || world().dailyUpdating) throw Error('Combat boundary unavailable');
  }
  function roster() {
    const before = world(), w = ptr(before.world);
    const offset = w.add(0x1e66).readU8() === 7 && w.add(0x1e6f).readU8() !== 0 ? 0x1e68 : 0x1e60;
    const countryIndex = w.add(offset + 4).readS16();
    if (countryIndex <= 0 || countryIndex > 10000) throw Error('Player country index bound');
    const country = at(0x233d8d0).readPointer().add(0x118).readPointer().add(countryIndex * 8).readPointer();
    if (country.add(0x20).readU64().toString() !== id(before.player)) throw Error('Player country tag changed');
    const head = country.add(0xd18).readPointer(), seen = new Set(), result = new Map(), observed = [];
    let node = head;
    while (!node.isNull()) {
      if (seen.has(node.toString()) || seen.size >= 100000) throw Error('Player roster cycle/bound');
      seen.add(node.toString());
      const army = node.readPointer(), next = node.add(0x10).readPointer();
      const vt = army.readPointer(), armyId = army.add(0x20).readU64().toString();
      if (army.add(0xd0).readU64().toString() !== id(before.player) || armyId === '0' || result.has(armyId)) throw Error('Player roster identity/owner mismatch');
      if (!vt.equals(at(0x1c42540)) && !vt.equals(at(0x1cca7e0))) throw Error('Player roster unknown class');
      result.set(armyId, { army: army.toString(), land: vt.equals(at(0x1c42540)) });
      observed.push({ node, army, next, armyId }); node = next;
    }
    if (!same(before, world()) || !country.add(0xd18).readPointer().equals(head)) throw Error('Roster context changed');
    for (const p of observed) if (!p.node.readPointer().equals(p.army) || !p.node.add(0x10).readPointer().equals(p.next) || p.army.add(0x20).readU64().toString() !== p.armyId)
      throw Error('Roster changed during read');
    return result;
  }
  function context(c) {
    const w = world(), resolved = roster().get(c.armyId);
    // Resolve the complete own roster before dereferencing any cached army pointer.
    if (!resolved || !resolved.land || resolved.army !== c.army || (!c.enabled && !c.stopPending) || c.sessionId !== sessionId())
      throw Error('Army lifetime/owner/session changed');
    return { world: w.world, army: c.army, armyId: c.armyId, uiThreadId: uiThread };
  }
  function restore(request) {
    checkThread();
    if (!request || request.sessionId !== sessionId() || !Array.isArray(request.configs) || request.configs.length > 100000) throw Error('Invalid restore session/configurations');
    if (configs.size !== 0) throw Error('Restore would overwrite a newer task configuration');
    const own = roster(), next = [], seen = new Set();
    for (const input of request.configs) {
      const armyId = id(input.armyId === undefined ? input.army_id : input.armyId);
      const center = input.centerProvinceId === undefined ? input.center : input.centerProvinceId;
      if (seen.has(armyId) || typeof input.enabled !== 'boolean' || !Number.isSafeInteger(center) || center <= 0 || center > 50000 ||
          !Number.isSafeInteger(input.radius) || input.radius < 0 || input.radius > 1000000) throw Error('Invalid restore entry');
      seen.add(armyId); const match = own.get(armyId);
      if (!match || !match.land) continue;
      next.push({ armyId, army: match.army, enabled: input.enabled, armyGeneration: ++generation,
        sessionId: sessionId(), revision: 1, manualEpoch: 0, centerProvinceId: center, radius: input.radius, lastDue: null, stopPending: false });
    }
    for (const c of configs.values()) disable(c.armyId, 'restore-replaced');
    configs.clear(); pending.clear();
    for (const c of next) {
      configs.set(c.armyId, c);
      if (typeof options.restoreSettings === 'function') options.restoreSettings(publicConfig(c));
    }
    emit('combat-restored', { sessionId: sessionId(), count: next.length });
    return { restored: next.length, sessionId: sessionId(), day: world().day, configs: next.map(publicConfig) };
  }
  function onSettings(event) {
    if (stopped || boundaryFailed || !['toggle', 'settings-applied'].includes(event.event)) return;
    const armyId = id('0x' + event.opaqueId), old = configs.get(armyId);
    if (!event.enabled && event.event === 'toggle') { disable(armyId, 'button-off'); return; }
    if (!Number.isSafeInteger(event.radius) || event.radius < 0 || event.radius > 1000000 ||
        !Number.isSafeInteger(event.centerProvinceId) || event.centerProvinceId <= 0) throw Error('Invalid combat settings');
    const c = { armyId, army: event.army, enabled: event.enabled, armyGeneration: old && old.army === event.army ? old.armyGeneration : ++generation,
      sessionId: sessionId(), revision: old ? old.revision + 1 : 1, manualEpoch: old ? old.manualEpoch : 0,
      centerProvinceId: event.centerProvinceId, radius: event.radius, lastDue: null, stopPending: false };
    configs.set(armyId, c); pending.delete(armyId);
    emit('combat-config', { ...publicConfig(c), sessionId: sessionId() });
  }
  function read(c, currentTarget) {
    const cx = context(c), beforeEligibility = orders.inspect(cx);
    // Waiting armies cannot issue a decision this frame. Do not scan every
    // province or invoke candidate route queries merely to return OrdersBlocked.
    // A complete world is never fabricated; the host already retries incomplete
    // snapshots after pause/lock/battle/mission conditions change.
    if (beforeEligibility.eligible !== true) return { snapshot_complete: false, snapshot: null, orders_permitted: false,
      phase: 'order-eligibility', reason: beforeEligibility.reason || 'Native orders unavailable',
      evidence: { order_eligibility: beforeEligibility, decision_scan_skipped: true } };
    const result = snapshotReader.read({ ...cx, armyGeneration: c.armyGeneration,
      sessionId: sessionId(), snapshotId: String(++serial), fow: fow(), getFowState: fow,
      center: c.centerProvinceId, radius: c.radius, currentTarget, sessionScopedIds: true });
    if (result.snapshot_complete) {
      const eligibility = orders.inspect(cx);
      result.snapshot.army.can_accept_orders = singlePlayerConfirmed && eligibility.eligible === true && result.evidence.own_target_scan_eligible === true;
      result.orders_permitted = result.snapshot.army.can_accept_orders;
      result.evidence.order_eligibility = eligibility;
      result.evidence.single_player_confirmed = singlePlayerConfirmed;
      result.evidence.generation = 'Full native IDs scoped to load-invalidated session; enemy intra-session ID reuse remains unverified';
    }
    return result;
  }
  function finishIdleCancellation(c) {
    if (!c.stopPending) return false;
    const before = world(), cx = context(c), army = ptr(cx.army);
    const empty = () => army.add(0x110).readS32() === 0 && army.add(0x100).readPointer().isNull() && army.add(0x108).readPointer().isNull();
    if (!empty()) return false;
    // A zero count alone is insufficient: require both empty endpoints, an
    // unchanged world/day and a second fresh resolution of the exact own army.
    if (!same(before, world()) || !same(cx, context(c)) || !empty()) throw Error('Idle cancellation context changed');
    disable(c.armyId, 'button-off-idle');
    return true;
  }
  function snapshot(request) {
    checkThread();
    const c = configs.get(id(request.armyId)); if (!c || (!c.enabled && !c.stopPending)) throw Error('Army not enabled');
    busy = true;
    try {
      if (finishIdleCancellation(c)) return { snapshot_complete: false, snapshot: null, orders_permitted: false,
        cancellation_complete: true, phase: 'idle-cancellation', reason: 'No remaining path; disabled without a native order', config: publicConfig(c) };
      const result = read(c, request.currentTarget);
      if (!result.snapshot_complete) return result;
      const token = { sessionId: sessionId(), armyGeneration: c.armyGeneration, taskRevision: c.revision,
        manualEpoch: c.manualEpoch, sequence: String(++serial) };
      pending.set(c.armyId, { token, day: result.snapshot.day, result, used: false });
      return { ...result, token, config: publicConfig(c) };
    } finally { busy = false; }
  }
  function targetValid(before, fresh, destination, c) {
    if (destination === c.centerProvinceId) return true;
    if (!fresh.range.includes(destination)) return false;
    const lostBefore = before.snapshot.provinces.some(p => p.id === destination && p.owned_by_player && p.occupied_by_hostile);
    if (lostBefore && fresh.snapshot.provinces.some(p => p.id === destination && p.owned_by_player && p.occupied_by_hostile)) return true;
    const enemyIds = new Set(before.snapshot.enemies.filter(e => e.province === destination && e.visible && e.legally_attackable).map(e => e.key.id));
    return fresh.snapshot.enemies.some(e => enemyIds.has(e.key.id) && e.province === destination && e.visible && e.legally_attackable);
  }
  function command(request) {
    checkThread();
    const c = configs.get(id(request.armyId)), saved = c && pending.get(c.armyId);
    if (!c || !saved || saved.used || !same(saved.token, request.token))
      return { accepted: false, mutated: false, reason: 'Unknown or consumed combat token' };
    const authorized = () => {
      try { context(c); const w = world(); return !boundaryFailed && (c.enabled || (c.stopPending && request.action === 'stop')) && !loadDepth && !w.dailyUpdating && w.day === saved.day &&
        saved.token.sessionId === sessionId() && saved.token.taskRevision === c.revision && saved.token.manualEpoch === c.manualEpoch &&
        saved.token.armyGeneration === c.armyGeneration && singlePlayerConfirmed; } catch (_) { return false; }
    };
    if (!authorized()) return { accepted: false, mutated: false, reason: 'Stale combat command' };
    busy = true; saved.used = true; let mutationStarted = false;
    try {
      if (!['move', 'stop'].includes(request.action)) throw Error('Unknown combat action');
      const fresh = read(c, request.action === 'move' ? request.destination : null);
      if (!fresh.snapshot_complete || !fresh.orders_permitted || fresh.snapshot.paused || !authorized())
        return { accepted: false, mutated: false, reason: 'Fresh command snapshot unavailable or blocked' };
      if (request.action === 'move' && !targetValid(saved.result, fresh, request.destination, c))
        return { accepted: false, mutated: false, reason: 'Target moved, disappeared, or left scope' };
      mutationStarted = true; ownMutation++;
      let result;
      try { result = orders.execute({ ...context(c), action: request.action, destination: request.destination, token: saved.token,
        guard: () => ({ authorized: authorized(), token: saved.token }) }); }
      finally { ownMutation--; }
      if (result.accepted && request.action === 'stop') c.stopPending = false;
      if (result.quarantined || (result.mutated && !result.accepted)) disable(c.armyId, 'native-order-unconfirmed');
      emit('combat-command', { armyId: c.armyId, action: request.action, destination: request.destination, result });
      return result;
    } catch (e) {
      if (mutationStarted) throw e;
      return { accepted: false, mutated: false, reason: 'Command validation failed: ' + String(e) };
    } finally { busy = false; }
  }
  function pump(thread) {
    if (stopped || boundaryFailed || busy || loadDepth) return;
    if (uiThread !== null && uiThread !== thread) throw Error('Combat UI thread changed');
    uiThread = thread;
    const w = world(); if (w.dailyUpdating) return;
    const identity = w.world + '/' + w.player;
    if (worldIdentity !== null && worldIdentity !== identity) rotate('world-player-changed');
    worldIdentity = identity; lastDay = w.day;
    if (!fow().confirmed) return;
    for (const c of configs.values()) {
      if ((!c.enabled && !c.stopPending) || c.lastDue === w.day) continue;
      try {
        context(c); c.lastDue = w.day;
        emit('combat-due', { ...publicConfig(c), day: w.day, sessionId: sessionId() });
      } catch (_) { disable(c.armyId, 'army-lifetime-or-owner-changed'); }
    }
  }
  function attach(rva, callbacks) {
    hooks.push(Interceptor.attach(at(rva), {
      onEnter(args) {
        hookDepth++; this.combatActive = true;
        try { if (callbacks.onEnter) callbacks.onEnter.call(this, args); }
        catch (e) { invalidateFow(); emit('combat-hook-error', { rva, reason: String(e) }); }
      },
      onLeave(retval) {
        try { if (callbacks.onLeave) callbacks.onLeave.call(this, retval); }
        catch (e) { invalidateFow(); emit('combat-hook-error', { rva, reason: String(e) }); }
        finally { if (this.combatActive) hookDepth--; }
      }
    }));
  }
  const specs = [
    [0x8275e0, '48 89 5c 24 08 55 56 57 41 54 41 55 41 56 41 57'],
    [0xa0b150, '48 89 5c 24 10 57 48 83 ec 20 4c 8b 41 28 0f b6'],
    [0x758430, '48 8b c4 55 53 56 57 41 54 41 55 41 56 41 57 48'],
    [0x5cdc60, '48 89 5c 24 18 55 56 57 48 8b ec 48 81 ec 80 00'],
    [0xd50340, '48 89 5c 24 20 44 88 44 24 18 48 89 54 24 10 55'],
    [0xd4fcb0, '48 89 5c 24 10 55 56 57 41 54 41 55 41 56 41 57'],
    [0x14ca2d0, '48 89 5c 24 08 57 48 83 ec 20 48 83 79 58 00 48'],
    [0x22bea0, '48 89 5c 24 10 48 89 6c 24 18 48 89 74 24 20 57'],
    [0x22b5a0, '44 88 4c 24 20 48 89 54 24 10 48 89 4c 24 08 55']
  ];
  for (const [rva, hex] of specs) {
    const expected = hex.split(' ').map(x => parseInt(x, 16)), actual = new Uint8Array(at(rva).readByteArray(expected.length));
    if (expected.some((b, i) => b !== actual[i])) throw Error('Combat hook prefix mismatch ' + rva.toString(16));
  }
  try {
    attach(0x8275e0, {
      onEnter() {
        this.outer = refreshDepth++ === 0;
        if (!this.outer) { if (refreshThread !== Process.getCurrentThreadId()) invalidateFow(); return; }
        invalidateFow(); this.before = world(); this.session = session; this.revision = fowRevision;
        this.tid = refreshThread = Process.getCurrentThreadId();
      },
      onLeave() {
        --refreshDepth;
        if (!this.outer) return;
        refreshThread = null;
        const after = world();
        if (!refreshDepth && !loadDepth && this.before && same(this.before, after) && this.session === session && this.revision === fowRevision)
          certificate = { ...after, source: 'native-0x8275e0-onLeave', confirmed: true, fresh: true, inProgress: false,
            epoch: ++epoch, revision: fowRevision, sessionId: sessionId(), tid: this.tid };
      }
    });
    attach(0xa0b150, { onEnter() { if (!refreshDepth || refreshThread !== Process.getCurrentThreadId()) invalidateFow(); } });
    attach(0x758430, { onEnter: invalidateFow });
    if (!options.externalLoadEvents) attach(0x5cdc60, { onEnter() { loadDepth++; rotate('native-load'); }, onLeave() { loadDepth--; invalidateFow(); } });
    for (const rva of [0xd50340, 0xd4fcb0]) attach(rva, { onEnter(args) {
      if (ownMutation) return;
      const army = args[0];
      if (!army.isNull() && army.readPointer().equals(at(0x1c42540))) disable(army.add(0x20).readU64().toString(), 'external-path-mutation');
    } });
    attach(0x14ca2d0, { onEnter(args) {
      if (ownMutation) return;
      const cmd = args[1], vt = cmd.readPointer();
      // Proven movement and Stop command layouts include exact typed army ID +58.
      if (vt.equals(at(0x1d1d3f8)) || vt.equals(at(0x1d1da88)))
        disable(cmd.add(0x58).readU64().toString(), 'external-movement-dispatch');
    } });
    for (const rva of [0x22bea0, 0x22b5a0]) attach(rva, { onEnter(args) {
      const battle = args[0], winner = args[1], loser = args[2], index = args[3].toUInt32() & 255;
      if (index > 1 || battle.add(0x44).readU8() !== 0 ||
          !winner.equals(battle.add(index === 0 ? 0x20 : 0x28).readPointer()) ||
          !loser.equals(battle.add(index === 0 ? 0x28 : 0x20).readPointer())) return;
      const count = loser.add(0xf8).readS32(); if (count < 0 || count > 1024) throw Error('Defeat roster bound');
      let node = loser.add(0xe8).readPointer(); const seen = new Set(), ids = [];
      while (!node.isNull()) {
        if (seen.has(node.toString()) || seen.size >= count) throw Error('Defeat roster chain');
        seen.add(node.toString()); const army = node.readPointer();
        if (!army.readPointer().equals(at(0x1c42540))) return;
        ids.push(army.add(0x20).readU64().toString()); node = node.add(0x10).readPointer();
      }
      if (ids.length !== count) throw Error('Incomplete defeat roster');
      ids.forEach(armyId => disable(armyId, 'battle-defeat'));
    } });
  } catch (e) { while (hooks.length) { hooks[hooks.length - 1].detach(); hooks.pop(); } throw e; }
  return Object.freeze({ onSettings, pump, snapshot, command, restore,
    boundaryFailure(reason) {
      if (boundaryFailed) return;
      boundaryFailed = String(reason);
      rotate(boundaryFailed);
    },
    onSaveEvent(event) {
      if (event.event === 'load-start') { loadDepth++; rotate('native-load'); }
      else if (event.event === 'load-success' || event.event === 'load-failed') { loadDepth = Math.max(0, loadDepth - 1); invalidateFow(); }
    },
    freeze: () => ({ version: 1, armies: [...configs.values()].map(c => ({ army_id: c.armyId, generation: '0',
      enabled: c.enabled, center: c.centerProvinceId, radius: c.radius })) }),
    disable: request => disable(request.armyId, request.reason || 'host-disable'),
    status: () => ({ stopped, boundaryFailed, sessionId: sessionId(), day: lastDay, uiThread, singlePlayerConfirmed,
      configs: [...configs.values()].map(publicConfig), pending: pending.size, hooks: hooks.length, activeCallbacks: hookDepth, busy,
      fow: { confirmed: !!certificate, epoch, revision: fowRevision }, orders: orders.status() }),
    disposeOnUi() {
      if (busy || ownMutation || hookDepth || (uiThread !== null && uiThread !== Process.getCurrentThreadId())) throw Error('Combat callbacks active or wrong disposal thread');
      for (const c of configs.values()) disable(c.armyId, 'runtime-disposed');
      while (hooks.length) { hooks[hooks.length - 1].detach(); hooks.pop(); }
      stopped = true; pending.clear(); return { stopped, safeToUnload: true, hooks: 0 };
    }
  });
}
