/* Independent current-visible target reader; concatenate before the caller.
 * Caller verifies the approved file SHA256 and supplies a confirmed UI thread
 * plus an invalidated-on-change, completed native FOW refresh certificate.
 * No hooks, RPC, orders, map writes, routes, strength comparison or hidden-unit scan.
 */
function createTargetReader(base) {
  'use strict';
  const queryReadableRange = typeof createNativeMemoryQuery === 'function' ? createNativeMemoryQuery() : address => Process.findRangeByAddress(address);
  const at = rva => base.add(rva);
  const MAX_PROVINCES = 50000, MAX_UNITS = 100000, MAX_COUNTRIES = 32767, MAX_MS = 5000;
  let busy = false, last = null;
  function fail(message) { throw Error(message); }
  // This cache belongs only to the current synchronous read, never a session.
  let regions = [], recent = null;
  function readable(address, size) {
    if (!Number.isSafeInteger(size) || size < 0 || address.isNull()) fail('Invalid game memory span');
    const end = address.add(size);
    if (end.compare(address) < 0) fail('Game memory span overflow');
    let cursor = address;
    while (cursor.compare(end) < 0) {
      let r = recent;
      if (!r || cursor.compare(r.base) < 0 || cursor.compare(r.end) >= 0) {
        let low = 0, high = regions.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (regions[mid].base.compare(cursor) <= 0) low = mid + 1;
          else high = mid;
        }
        r = low ? regions[low - 1] : null;
        if (!r || cursor.compare(r.end) >= 0) {
          const found = queryReadableRange(cursor);
          if (!found || !found.protection.includes('r')) fail('Unreadable game memory');
          r = { base: found.base, end: found.base.add(found.size) }; regions.splice(low, 0, r);
        }
        recent = r;
      }
      if (r.end.compare(cursor) <= 0) fail('Invalid readable region');
      cursor = r.end.compare(end) < 0 ? r.end : end;
    }
  }
  function span(begin, end, stride, limit) {
    if (end.compare(begin) < 0) fail('Reversed vector');
    const bytes = Number(end.sub(begin).toString());
    if (!Number.isSafeInteger(bytes) || bytes % stride || bytes / stride > limit) fail('Vector bounds');
    if (bytes) readable(begin, bytes);
    return bytes / stride;
  }
  if (Process.arch !== 'x64') fail('Target reader requires Windows x64');
  const prefix = '48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 20 80'.split(' ').map(x => parseInt(x, 16));
  readable(at(0xd54a60), prefix.length);
  const actual = new Uint8Array(at(0xd54a60).readByteArray(prefix.length));
  if (prefix.some((b, i) => b !== actual[i])) fail('Hostility function prefix mismatch');
  regions = []; recent = null;
  const hostileArmy = new NativeFunction(at(0xd54a60), 'uint8', ['pointer', 'pointer'],
    { abi: 'win64', scheduling: 'exclusive', exceptions: 'steal' });

  function tagAt(p) {
    readable(p, 8);
    return { value: p.readU64(), index: p.add(4).readS16(), kind: p.add(6).readU8(), valid: p.add(7).readU8() !== 0 };
  }
  const tagText = t => '0x' + t.value.toString(16);
  // Player controllability is a separate rule. Special-country targets must not
  // inherit the player's kind/index restrictions.
  function validTag(t) { return t.valid && t.index >= 0 && t.index <= MAX_COUNTRIES; }
  function worldState() {
    const world = at(0x233fe78).readPointer(); readable(world, 0x23a7);
    if (world.add(0x1e10).readU8() !== 0) fail('Daily update in progress');
    const offset = world.add(0x1e66).readU8() === 7 && world.add(0x1e6f).readU8() !== 0 ? 0x1e68 : 0x1e60;
    const player = tagAt(world.add(offset));
    if (!validTag(player) || player.kind === 7 || player.index === 0) fail('No valid controllable player');
    return { world, player, day: world.add(0x1dd0).readS32() };
  }
  function certificate(fow, current, sessionId) {
    if (!fow || fow.confirmed !== true || fow.inProgress !== false || fow.fresh !== true ||
        fow.source !== 'native-0x8275e0-onLeave' || !Number.isSafeInteger(fow.epoch) || fow.epoch < 1 ||
        !Number.isSafeInteger(fow.revision) || fow.revision < 0 || fow.sessionId !== sessionId ||
        fow.world !== current.world.toString() || fow.player !== tagText(current.player) || fow.day !== current.day)
      fail('FOW freshness unconfirmed');
    // Copy, rather than retain the caller's mutable certificate object.
    return JSON.stringify([fow.sessionId, fow.world, fow.player, fow.day, fow.epoch, fow.revision]);
  }
  function read(input) {
    const incomplete = (reason, phase) => ({ targets_complete: false, orders_permitted: false,
      provinces: [], enemies: [], reason, phase });
    if (busy) return incomplete('Reentrant target read', 'entry');
    const started = Date.now(); let phase = 'entry';
    busy = true; regions = []; recent = null;
    try {
      if (!input || !Number.isSafeInteger(input.uiThreadId) || input.uiThreadId <= 0 ||
          input.uiThreadId !== Process.getCurrentThreadId()) fail('Unconfirmed game/UI thread');
      if (!input.army || typeof input.getFowState !== 'function' ||
          typeof input.sessionId !== 'string' || !input.sessionId || input.sessionId.length > 256)
        fail('Army, session and live FOW evidence provider are required');
      phase = 'fow-freshness';
      const initial = worldState();
      const epochProof = certificate(input.fow, initial, input.sessionId);
      if (certificate(input.getFowState(), initial, input.sessionId) !== epochProof) fail('FOW certificate changed');
      const checkTime = () => { if (Date.now() - started > MAX_MS) fail('Target read deadline exceeded'); };
      phase = 'identity';
      const manager = at(0x233d8d0).readPointer(); readable(manager, 0x120);
      const countries = manager.add(0x118).readPointer();
      const countryCache = new Map();
      function countryFor(tag) {
        if (!validTag(tag)) fail('Invalid country Tag');
        const key = tagText(tag);
        if (countryCache.has(key)) return countryCache.get(key);
        const slot = countries.add(tag.index * 8); readable(slot, 8);
        const country = slot.readPointer(); readable(country, 0x1558);
        if (country.add(0x20).readU64().compare(tag.value) !== 0) fail('Country/Tag mismatch');
        countryCache.set(key, country); return country;
      }
      countryFor(initial.player);
      const special = [0x233d8a4, 0x233d8d8, 0x233d8dc].map(rva => at(rva).readS32());
      if (special.some(i => i < 0 || i > MAX_COUNTRIES))
        fail('Invalid special-country indices');
      const army = input.army; readable(army, 0x240);
      if (!army.readPointer().equals(at(0x1c42540))) fail('Unsupported player army vtable');
      const ownTag = tagAt(army.add(0xd0));
      if (!validTag(ownTag) || ownTag.value.compare(initial.player.value) !== 0) fail('Army not owned by player');
      const armyId = army.add(0x20).readU64();
      if (armyId.toString() === '0') fail('Invalid controlled army ID');
      const origin = army.add(0xe8).readPointer(); readable(origin, 0x30);
      const attackerEligible = army.add(0x203).readU8() === 0 && army.add(0x204).readU8() === 0 &&
        (special.includes(ownTag.index) || army.add(0x207).readU8() === 0);
      const map = at(0x233fed8).readPointer(); readable(map, 0x700);
      const first = map.add(0x6f0).readPointer(), end = map.add(0x6f8).readPointer();
      const total = span(first, end, 0x2e10, MAX_PROVINCES);
      if (!total || !initial.world.add(0x1ca8).readPointer().equals(first)) fail('World/map province mismatch');
      const originId = origin.add(0x20).readS32();
      if (originId <= 0 || originId >= total || !first.add(originId * 0x2e10).equals(origin)) fail('Invalid army province');
      // Optional same-operation geography coverage. Outside this proven scope
      // no enemy/controller data is needed by the regional decision. Retain the
      // full province identity/ownership DTO while leaving occupation false there.
      let scopeIds = null, scopeProvinces = null;
      if (input.scope !== undefined) {
        const scope = input.scope;
        if (!scope || scope.world !== initial.world.toString() || scope.day !== initial.day ||
            scope.player !== initial.player.value.toString() || scope.armyId !== armyId.toString() || scope.origin !== originId ||
            !Array.isArray(scope.ids) || !Array.isArray(scope.provinces) || !scope.ids.length ||
            scope.provinces.length > MAX_PROVINCES || scope.ids.length > scope.provinces.length) fail('Invalid target scope context');
        scopeProvinces = new Map();
        for (const p of scope.provinces) {
          if (!p || !Number.isSafeInteger(p.id) || p.id <= 0 || p.id >= total || scopeProvinces.has(p.id) || typeof p.owned_by_player !== 'boolean') fail('Invalid target scope province');
          scopeProvinces.set(p.id, { id: p.id, owned_by_player: p.owned_by_player, occupied_by_hostile: false });
        }
        scopeIds = new Set();
        for (const id of scope.ids) {
          if (!scopeProvinces.has(id) || scopeIds.has(id)) fail('Invalid target scope IDs');
          scopeIds.add(id);
        }
        if (!scopeProvinces.has(originId)) fail('Target scope omits origin metadata');
      }
      const relations = new Map();
      // Exact controller->army-owner relation used at native D4FE76..D4FED9.
      // Do not call that routine: it performs arrival/siege side effects.
      function hostileController(controller) {
        if (controller.value.compare(initial.player.value) === 0) return false;
        const key = tagText(controller);
        if (relations.has(key)) return relations.get(key);
        const country = countryFor(controller);
        const count = country.add(0x1554).readS32();
        if (count < 0 || count > MAX_COUNTRIES) fail('Hostility table count');
        const entries = country.add(0x1548).readPointer();
        if (count) readable(entries, count * 16);
        let hostile = special.includes(controller.index) || special.includes(initial.player.index);
        for (let j = 0; j < count; ++j) {
          const index = entries.add(j * 16).readS32();
          if (index < 0 || index > MAX_COUNTRIES) fail('Invalid hostility table entry');
          if (index === initial.player.index) hostile = true;
        }
        relations.set(key, hostile); return hostile;
      }
      const provinces = scopeProvinces ? [...scopeProvinces.values()] : [], enemies = [], observed = [], seenUnits = new Set(), seenIds = new Set();
      const metrics = { provinceCount: total, visibleLandCount: 0, visibleUnitNodes: 0,
        nativeHostilityCalls: 0, occupationRelationQueries: 0, hostileOccupiedCount: 0, enemyCount: 0,
        scopeProvinceCount: scopeIds ? scopeIds.size : null };
      phase = 'visible-targets';
      const scanIds = scopeIds ? [...scopeIds] : Array.from({ length: total - 1 }, (_, i) => i + 1);
      for (const id of scanIds) {
        if ((id & 255) === 0) checkTime();
        const p = first.add(id * 0x2e10);
        if (p.add(0x20).readS32() !== id) fail('Province ID/index mismatch');
        const g = p.add(0x28).readPointer(); readable(g, 0x230);
        if (g.add(0x150).readS32() !== id) fail('Province geometry ID mismatch');
        const flags = g.add(0x228).readU8();
        if (!(flags & 8) || (flags & 0x10) || (g.add(0x229).readU8() & 8)) {
          if (scopeIds) fail('Target scope contains inadmissible land');
          continue;
        }
        const fog958 = p.add(0x958).readU8(), fog959 = p.add(0x959).readU8();
        const hidden = (fog959 & 0x20) !== 0 && (fog958 & 2) !== 0;
        const owner = tagAt(p.add(0x468));
        const owned = owner.valid && owner.value.compare(initial.player.value) === 0;
        // Own territory normally grants sight. Treat contradictory fresh evidence
        // as incomplete, instead of leaking a controller under hidden fog.
        if (owned && hidden) fail('Owned province visibility is inconsistent');
        let occupied = false;
        if (owned) {
          const controller = tagAt(p.add(0x470));
          if (!validTag(controller)) fail('Owned province has invalid controller');
          occupied = hostileController(controller);
          ++metrics.occupationRelationQueries;
          if (occupied) ++metrics.hostileOccupiedCount;
        }
        if (scopeProvinces) {
          const expected = scopeProvinces.get(id);
          if (expected.owned_by_player !== owned) fail('Scoped ownership changed since geography');
          expected.occupied_by_hostile = occupied;
        } else provinces.push({ id, owned_by_player: owned, occupied_by_hostile: occupied });
        if (hidden) continue;
        ++metrics.visibleLandCount;
        // Critical privacy boundary: never even read p+350 for hidden provinces.
        const head = p.add(0x350).readPointer();
        const observation = { p, fog958, fog959, head, owner: owner.value,
          controller: owned ? p.add(0x470).readU64() : null, units: [] };
        observed.push(observation);
        let node = head;
        while (!node.isNull()) {
          checkTime();
          if (++metrics.visibleUnitNodes > MAX_UNITS) fail('Visible unit list bounds');
          const nodeKey = node.toString();
          if (seenUnits.has(nodeKey)) fail('Duplicate or cyclic unit list node');
          seenUnits.add(nodeKey); readable(node, 0x18);
          const unit = node.readPointer(), next = node.add(0x10).readPointer();
          readable(unit, 8);
          const vtable = unit.readPointer();
          if (vtable.equals(at(0x1cca7e0))) { node = next; continue; }
          if (!vtable.equals(at(0x1c42540))) fail('Unsupported visible unit vtable');
          readable(unit, 0x240);
          if (!unit.add(0xe8).readPointer().equals(p)) fail('Visible unit province changed');
          const tag = tagAt(unit.add(0xd0)); countryFor(tag);
          const id64 = unit.add(0x20).readU64(), idText = '0x' + id64.toString(16);
          if (id64.toString() === '0' || seenIds.has(idText)) fail('Invalid or duplicate visible army ID');
          seenIds.add(idText);
          const regimentCount = span(unit.add(0x30).readPointer(), unit.add(0x38).readPointer(), 8, MAX_UNITS);
          const retreating = unit.add(0x203).readU8() !== 0 || unit.add(0x204).readU8() !== 0;
          const exileFlagApplies = tag.kind !== 7 && !special.includes(tag.index);
          const exiled = exileFlagApplies && unit.add(0x207).readU8() !== 0;
          observation.units.push({ node, unit, next, id: id64, tag: tag.value, retreating, exiled,
            exileFlagApplies, regimentCount });
          if (attackerEligible && !unit.equals(army) && regimentCount > 0 && !retreating && !exiled) {
            ++metrics.nativeHostilityCalls;
            if (hostileArmy(army, unit) !== 0) {
              enemies.push({ key: { id: idText, generation: 0 }, province: id,
                visible: true, legally_attackable: true });
            }
          }
          node = next;
        }
        checkTime();
      }
      phase = 'final-validation';
      const final = worldState();
      if (!final.world.equals(initial.world) || final.player.value.compare(initial.player.value) !== 0 || final.day !== initial.day ||
          !at(0x233d8d0).readPointer().equals(manager) || !manager.add(0x118).readPointer().equals(countries) ||
          !at(0x233fed8).readPointer().equals(map) || !map.add(0x6f0).readPointer().equals(first) || !map.add(0x6f8).readPointer().equals(end) ||
          army.add(0x20).readU64().compare(armyId) !== 0 || !army.add(0xe8).readPointer().equals(origin) ||
          army.add(0xd0).readU64().compare(ownTag.value) !== 0 || !army.readPointer().equals(at(0x1c42540)))
        fail('World/player/army changed');
      const finalAttackerEligible = army.add(0x203).readU8() === 0 && army.add(0x204).readU8() === 0 &&
        (special.includes(ownTag.index) || army.add(0x207).readU8() === 0);
      if (finalAttackerEligible !== attackerEligible) fail('Controlled army target eligibility changed');
      for (const record of observed) {
        const p = record.p;
        if (p.add(0x958).readU8() !== record.fog958 || p.add(0x959).readU8() !== record.fog959 ||
            !p.add(0x350).readPointer().equals(record.head) || p.add(0x468).readU64().compare(record.owner) !== 0 ||
            (record.controller && p.add(0x470).readU64().compare(record.controller) !== 0)) fail('Visible province state changed');
        for (const u of record.units) {
          if (!u.node.readPointer().equals(u.unit) || !u.node.add(0x10).readPointer().equals(u.next) ||
              u.unit.add(0x20).readU64().compare(u.id) !== 0 || !u.unit.add(0xe8).readPointer().equals(p) ||
              u.unit.add(0xd0).readU64().compare(u.tag) !== 0 || !u.unit.readPointer().equals(at(0x1c42540)))
            fail('Visible army identity changed');
          const retreating = u.unit.add(0x203).readU8() !== 0 || u.unit.add(0x204).readU8() !== 0;
          const exiled = u.exileFlagApplies && u.unit.add(0x207).readU8() !== 0;
          if (retreating !== u.retreating || exiled !== u.exiled ||
              span(u.unit.add(0x30).readPointer(), u.unit.add(0x38).readPointer(), 8, MAX_UNITS) !== u.regimentCount)
            fail('Visible army target eligibility changed');
        }
        checkTime();
      }
      if (certificate(input.getFowState(), final, input.sessionId) !== epochProof) fail('FOW changed during target read');
      if (initial.world.add(0x1e10).readU8() !== 0) fail('Daily update began during target read');
      checkTime();
      metrics.enemyCount = enemies.length; metrics.durationMs = Date.now() - started;
      const result = { targets_complete: true, orders_permitted: false, sessionId: input.sessionId,
        world: initial.world.toString(), player: tagText(initial.player), day: initial.day,
        armyId: '0x' + armyId.toString(16), origin: originId, attacker_eligible: attackerEligible,
        provinces, enemies, scope_ids: scopeIds ? [...scopeIds] : null, count: metrics, evidence: { fow: JSON.parse(epochProof), specialCountryIndices: special,
          completeness: scopeIds ? 'all decision targets inside supplied same-operation geographic scope; outside occupation unscanned' : 'all visible target provinces',
          hostility: 'native-0xd54a60', occupation: 'controller-country-inline-0xd4fe76',
          target_states: 'nonempty-land-army-not-retreating-not-exiled',
          native_routes: 'not-read', command_eligibility: 'not-complete', generation: 'caller-must-bind-session',
          fresh_fow_is_caller_certified: true } };
      last = { ok: true, count: metrics }; return result;
    } catch (e) {
      // Never emit any partially collected units, province targets or their
      // counts after freshness/identity failures. No last-visible-unit cache.
      const result = incomplete(String(e), phase); last = { ok: false, reason: result.reason, phase }; return result;
    } finally { busy = false; regions = []; recent = null; }
  }
  return Object.freeze({ read, status: () => ({ busy, last }) });
}
