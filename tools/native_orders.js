/* Synchronous native automatic orders for the hash-verified unrestricted EXE.
 * Load native_routes_module.js first. No hooks, timers, RPC or memory-field writes.
 * Caller owns verified main-thread/session/roster/target and manual-dispatch epochs.
 * guard() must freshly authorize the exact token before AND after every native call.
 * Only ordinary unattached player land armies without native mission/context are
 * supported. Unknown contexts block; no mutator is used as an eligibility query.
 */
function createNativeOrders(module, config) {
  'use strict';
  const queryReadableRange = typeof createNativeMemoryQuery === 'function' ? createNativeMemoryQuery() : address => Process.findRangeByAddress(address);
  config = config || {};
  const at = n => module.base.add(n), MAX = 50000;
  const routes = createNativeRoutesModule(module, config), receipts = new Map(), sequences = new Map();
  let busy = false, quarantined = false, quarantineReason = null;
  const fail = s => { throw Error(s); };
  function readable(p, size) {
    if (p.isNull()) fail('Null order memory span');
    const end = p.add(size); let cursor = p;
    if (end.compare(p) < 0) fail('Order memory overflow');
    while (cursor.compare(end) < 0) {
      const r = queryReadableRange(cursor);
      if (!r || !r.protection.includes('r')) fail('Unreadable order memory');
      const limit = r.base.add(r.size);
      if (limit.compare(cursor) <= 0) fail('Invalid order memory region');
      cursor = limit.compare(end) < 0 ? limit : end;
    }
  }
  for (const [rva, bytes] of [
    [0xd50340, '48 89 5c 24 20 44 88 44 24 18 48 89 54 24 10 55'],
    [0xd4fcb0, '48 89 5c 24 10 55 56 57 41 54 41 55 41 56 41 57'],
    [0x7e01b0, '40 53 48 83 ec 20 80 79 48 00 48 8b d9 74 0e']
  ]) {
    const expected = bytes.split(' ').map(x => parseInt(x, 16)); readable(at(rva), expected.length);
    const actual = new Uint8Array(at(rva).readByteArray(expected.length));
    if (expected.some((v, i) => actual[i] !== v)) fail('Native order prefix mismatch at ' + rva.toString(16));
  }
  const opts = { abi: 'win64', scheduling: 'exclusive', exceptions: 'steal' };
  const move = new NativeFunction(at(0xd50340), 'void', ['pointer', 'pointer', 'uint8', 'uint8'], opts);
  const stop = new NativeFunction(at(0xd4fcb0), 'void', ['pointer', 'uint8', 'uint8'], opts);
  const paused = new NativeFunction(at(0x7e01b0), 'uint8', ['pointer'], opts);
  function exact(value, allowZero = false) {
    if (Number.isSafeInteger(value) && value >= 0) value = String(value);
    if (typeof value !== 'string' || !/^(0x[0-9a-f]+|[0-9]+)$/i.test(value)) fail('Inexact order identity');
    const hex = /^0x/i.test(value), digits = value.replace(/^0x/i, '').replace(/^0+/, '') || '0';
    if (hex ? digits.length > 16 : digits.length > 20 || digits.length === 20 && digits > '18446744073709551615') fail('Order identity overflow');
    const id = uint64(value).toString(); if (!allowZero && id === '0') fail('Zero order identity'); return id;
  }
  function tokenKey(t) {
    if (!t || typeof t.sessionId !== 'string' || !t.sessionId || t.sessionId.length > 256) fail('Missing order session');
    for (const k of ['armyGeneration', 'taskRevision', 'manualEpoch'])
      if (!Number.isSafeInteger(t[k]) || t[k] < 0) fail('Invalid order ' + k);
    return JSON.stringify([t.sessionId, t.armyGeneration, t.taskRevision, t.manualEpoch, exact(t.sequence)]);
  }
  function listView(header) {
    readable(header, 0x18);
    const count = header.add(0x10).readS32();
    if (count < 0 || count > MAX || header.add(0x14).readU8() !== 0) fail('Invalid/pending army route');
    const ids = [], nodes = [], seen = new Set(); let node = header.readPointer(), prev = ptr(0);
    for (let i = 0; i < count; i++) {
      const key = node.toString();
      if (node.isNull() || seen.has(key)) fail('Army route cycle/null');
      readable(node, 0x20);
      if (!node.add(8).readPointer().equals(prev) || node.add(0x18).readU8() !== 0) fail('Army route link/tombstone');
      const id = node.readS32(); if (id <= 0) fail('Invalid army route province');
      ids.push(id); nodes.push(key); seen.add(key); prev = node; node = node.add(0x10).readPointer();
    }
    if (!node.isNull() || !header.add(8).readPointer().equals(prev)) fail('Army route tail mismatch');
    return { ids, nodes };
  }
  function idleMission(army) {
    const mission = army.add(0x1f8).readPointer();
    if (mission.isNull()) return mission.toString();
    // CUnit's constructor installs the shared idle object from +2340020.
    // D3C560 skips every mission tick when vslot+50 returns zero. Recognize
    // only this exact singleton/type and its verified constant-zero leaf;
    // never invoke an arbitrary task's virtual function as an eligibility test.
    if (!mission.equals(at(0x2340020).readPointer())) fail('Native mission');
    readable(mission, 0x10);
    const vtable = mission.readPointer();
    if (!vtable.equals(at(0x1d1e800))) fail('Unknown idle mission type');
    readable(vtable, 0x88);
    for (const [slot, rva, bytes] of [[0x50, 0x8f480, [0x33, 0xc0, 0xc3]],
      [0x78, 0x8f450, [0x32, 0xc0, 0xc3]], [0x80, 0x8f450, [0x32, 0xc0, 0xc3]]]) {
      if (!vtable.add(slot).readPointer().equals(at(rva))) fail('Idle mission slot changed');
      readable(at(rva), bytes.length);
      const actual = new Uint8Array(at(rva).readByteArray(bytes.length));
      if (bytes.some((value, index) => actual[index] !== value)) fail('Idle mission constant leaf changed');
    }
    return mission.toString();
  }
  function state(input) {
    if (!input || !Number.isSafeInteger(input.uiThreadId) || input.uiThreadId <= 0 || Process.getCurrentThreadId() !== input.uiThreadId)
      fail('Not on verified UI thread');
    const army = ptr(input.army), world = at(0x233fe78).readPointer();
    readable(world, 0x1e70); readable(army, 0x211);
    if (!world.equals(ptr(input.world)) || world.add(0x1e10).readU8() !== 0) fail('World changed or daily update active');
    const armyId = army.add(0x20).readU64().toString();
    if (!army.readPointer().equals(at(0x1c42540)) || armyId !== exact(input.armyId)) fail('Army identity/class changed');
    const tagOffset = world.add(0x1e66).readU8() === 7 && world.add(0x1e6f).readU8() !== 0 ? 0x1e68 : 0x1e60;
    const player = world.add(tagOffset).readU64().toString();
    if (world.add(tagOffset + 7).readU8() === 0 || world.add(tagOffset + 6).readU8() === 7 || world.add(tagOffset + 4).readS16() <= 0 || army.add(0xd0).readU64().toString() !== player)
      fail('Not the active normal player army');
    const originPointer = army.add(0xe8).readPointer(); readable(originPointer, 0x28);
    const origin = originPointer.add(0x20).readS32(); if (origin <= 0) fail('Invalid army origin');
    const path = listView(army.add(0x100));
    const begin = army.add(0x30).readPointer(), end = army.add(0x38).readPointer(), size = Number(end.sub(begin).toString());
    if (end.compare(begin) <= 0 || !Number.isSafeInteger(size) || size % 8 || size / 8 > 100000) fail('Empty or invalid regiment vector');
    readable(begin, size);
    for (const [offset, label] of [[0x202, 'Movement locked'], [0x203, 'Retreat'], [0x204, 'Shattered retreat'], [0x207, 'Exiled']])
      if (army.add(offset).readU8() !== 0) fail(label);
    for (const [offset, label] of [[0xc0, 'Battle'], [0xc8, 'Siege context'], [0x50, 'Attached to another unit'],
      [0x58, 'Has followers'], [0x98, 'Native context 98'], [0xa0, 'Native context A0']])
      if (!army.add(offset).readPointer().isNull()) fail(label);
    const missionIdentity = idleMission(army);
    if (!army.add(0xa8).readPointer().equals(army.add(0xb0).readPointer())) fail('Native associated context vector');
    const manager = world.add(0x1e00).readPointer(); readable(manager, 0x420);
    if (!manager.readPointer().equals(at(0x1cb8460))) fail('Unsupported manager');
    const pause = manager.add(0x418).readPointer(); readable(pause, 0x58);
    if (!pause.add(0x50).readPointer().equals(manager) || paused(pause) !== 0) fail('Paused or invalid pause owner');
    const day = world.add(0x1dd0).readS32();
    const identity = JSON.stringify([world.toString(), army.toString(), armyId, player, day, originPointer.toString(), origin,
      begin.toString(), end.toString(), manager.toString(), pause.toString(), missionIdentity]);
    const context = JSON.stringify([identity, path.ids, path.nodes, army.add(0xf0).readPointer().toString(), army.add(0xf8).readPointer().toString()]);
    return { army, armyId, origin, path, day, player, identity, context };
  }
  function inspect(input) {
    try {
      if (quarantined || routes.status().poisoned) fail(quarantineReason || 'Native writer quarantined');
      const s = state(input);
      return { eligible: true, reason: null, armyId: s.armyId, origin: s.origin, path: s.path.ids.slice(),
        day: s.day, player: s.player, identity: s.identity };
    } catch (e) { return { eligible: false, reason: String(e), quarantined }; }
  }
  function ownership(s, token) {
    const receipt = receipts.get(s.armyId);
    if (!receipt || receipt.sessionId !== token.sessionId || receipt.armyGeneration !== token.armyGeneration || receipt.manualEpoch !== token.manualEpoch)
      return false;
    const consumed = receipt.path.length - s.path.ids.length;
    if (consumed < 0 || s.origin !== (consumed === 0 ? receipt.origin : receipt.path[consumed - 1])) return false;
    return s.path.ids.every((id, i) => id === receipt.path[consumed + i] && s.path.nodes[i] === receipt.nodes[consumed + i]);
  }
  function execute(input) {
    let mutated = false, acceptedReceipt = null;
    const result = (accepted, reason, extra = {}) => ({ accepted, mutated, quarantined, reason, ...extra });
    if (busy || quarantined || routes.status().poisoned) return result(false, quarantined ? quarantineReason : 'Writer busy or route helper quarantined');
    busy = true;
    try {
      const key = tokenKey(input.token), token = JSON.parse(JSON.stringify(input.token));
      if (!['move', 'stop'].includes(input.action)) fail('Unknown automatic action');
      const authorize = () => {
        if (typeof input.guard !== 'function') fail('Missing fresh order authorization');
        const check = input.guard();
        if (!check || check.authorized !== true || tokenKey(check.token) !== key) fail('Order revoked or stale');
      };
      authorize();
      const before = state(input), scope = JSON.stringify([token.sessionId, before.armyId, token.armyGeneration]);
      const sequence = exact(token.sequence), previousSequence = sequences.get(scope);
      if (previousSequence !== undefined && uint64(sequence).compare(uint64(previousSequence)) <= 0) fail('Replayed order sequence');
      if (before.path.ids.length && !ownership(before, token)) fail('Existing path is not owned by this task');
      if (input.action === 'stop' && !ownership(before, token)) fail('No valid cancellation receipt');
      const stable = () => {
        authorize();
        const next = state(input); if (next.context !== before.context) fail('Order context changed before mutation');
        return next;
      };
      const afterMutation = expected => {
        authorize(); const after = state(input);
        if (after.identity !== before.identity || JSON.stringify(after.path.ids) !== JSON.stringify(expected)) fail('Native installed path did not match complete request');
        return after;
      };
      if (input.action === 'stop') {
        stable();
        if (before.path.ids.length) { mutated = true; stop(before.army, 0, 0); }
        afterMutation([]); receipts.delete(before.armyId); sequences.set(scope, sequence);
        return result(true, 'Owned movement cancelled');
      }
      if (!Number.isSafeInteger(input.destination) || input.destination <= 0 || input.destination > 0x7fffffff) fail('Invalid move destination');
      const queried = routes.withRoute({ ...input, goals: [input.destination] }, route => {
        stable();
        if (route.origin !== before.origin || route.destination !== input.destination) fail('Fresh route origin/destination changed');
        if (route.ids.length) { mutated = true; move(before.army, route.list, 1, 0); }
        else if (before.path.ids.length) { mutated = true; stop(before.army, 0, 0); }
        const after = afterMutation(route.ids);
        acceptedReceipt = { sessionId: token.sessionId, armyGeneration: token.armyGeneration, taskRevision: token.taskRevision,
          manualEpoch: token.manualEpoch, sequence, armyId: before.armyId, origin: before.origin,
          destination: input.destination, path: after.path.ids.slice(), nodes: after.path.nodes.slice() };
        return true;
      });
      if (!queried.routes_complete || queried.consumed !== true || queried.result !== true || !acceptedReceipt)
        fail(queried.reason || 'No admissible native land route');
      authorize();
      // Success is acknowledged only after the private temporary chain was freed.
      receipts.set(before.armyId, acceptedReceipt); sequences.set(scope, sequence);
      return result(true, 'Native complete path verified', { receipt: { ...acceptedReceipt, path: acceptedReceipt.path.slice(), nodes: acceptedReceipt.nodes.slice() } });
    } catch (e) {
      if (mutated || routes.status().poisoned) { quarantined = true; quarantineReason = String(e); }
      return result(false, String(e));
    } finally { busy = false; }
  }
  function revoke(armyId, reason = 'External command/session invalidation') {
    try { return { revoked: receipts.delete(exact(armyId)), reason: String(reason).slice(0, 256) }; }
    catch (e) { return { revoked: false, reason: String(e) }; }
  }
  return Object.freeze({ inspect, execute, revoke,
    status: () => ({ busy, quarantined: quarantined || routes.status().poisoned, reason: quarantineReason, receipts: receipts.size }) });
}
