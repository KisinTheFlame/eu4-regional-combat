'use strict';
// Composition tests use synthetic memory plus the independently tested reader contracts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_snapshot.js'), 'utf8');
function fixture(mode = 'normal', count = 5) {
  const memory = new Map(), state = { tid: 7, pauseCalls: 0, routeCalls: 0, revision: 1, goals: [], regionQueries: 0, readable: true };
  const val = x => x instanceof U64 ? x.n : BigInt(x);
  class U64 { constructor(x) { this.n = val(x); } toString(radix = 10) { return this.n.toString(radix); } compare(x) { return this.n < val(x) ? -1 : this.n > val(x) ? 1 : 0; } }
  class Pointer extends U64 {
    add(x) { return new Pointer(this.n + val(x)); } sub(x) { return new Pointer(this.n - val(x)); }
    equals(x) { return this.compare(x) === 0; } isNull() { return this.n === 0n; } toString() { return '0x' + this.n.toString(16); }
    read(n) { let v = 0n; for (let i = 0; i < n; i++) v |= BigInt(memory.get(this.n + BigInt(i)) || 0) << BigInt(8 * i); return v; }
    write(v, n) { v = BigInt.asUintN(n * 8, val(v)); for (let i = 0; i < n; i++) memory.set(this.n + BigInt(i), Number((v >> BigInt(i * 8)) & 255n)); }
    readPointer() { return new Pointer(this.read(8)); } readU64() { return new U64(this.read(8)); }
    readS32() { return Number(BigInt.asIntN(32, this.read(4))); } readS16() { return Number(BigInt.asIntN(16, this.read(2))); }
    readU8() { return Number(this.read(1)); } readByteArray(n) { return Uint8Array.from(Array.from({ length: n }, (_, i) => this.add(i).readU8())).buffer; }
  }
  const ptr = x => new Pointer(x), uint64 = x => new U64(x), set = (p, x, n = 8) => p.write(x, n);
  const base = ptr(0x140000000n), world = ptr(0x200000000n), army = ptr(0x210000000n), origin = ptr(0x220000000n);
  const manager = ptr(0x230000000n), pause = ptr(0x240000000n), regiment = ptr(0x250000000n);
  const armyId = '0xfedcba9800000036', player = '0x010000b900534143';
  set(base.add(0x233fe78), world); set(world.add(0x1dd0), 56678904, 4); set(world.add(0x1e60), player);
  set(world.add(0x1e00), manager); set(manager, base.add(0x1cb8460)); set(manager.add(0x418), pause); set(pause.add(0x50), manager);
  set(army, base.add(0x1c42540)); set(army.add(0x20), armyId); set(army.add(0xd0), player);
  set(army.add(0xe8), origin); set(origin.add(0x20), 1, 4); set(army.add(0x30), regiment); set(army.add(0x38), regiment.add(8));
  '40 53 48 83 ec 20 80 79 48 00 48 8b d9 74 0e'.split(' ').forEach((b, i) => set(base.add(0x7e01b0 + i), parseInt(b, 16), 1));
  const cert = () => ({ confirmed: true, inProgress: false, fresh: true, source: 'native-0x8275e0-onLeave',
    sessionId: 'load-1', world: world.toString(), player, day: 56678904, epoch: 1, revision: state.revision });
  function header() { return { world: world.toString(), day: 56678904, armyId, origin: 1, player }; }
  const provinces = Array.from({ length: count }, (_, i) => ({ id: i + 1, owned_by_player: i % 2 === 0, occupied_by_hostile: i === 2 || mode === 'overflow' }));
  const edges = Array.from({ length: count - 1 }, (_, i) => [i + 1, i + 2]);
  const enemy = { key: { id: '0x123400000036', generation: 0 }, province: 2, visible: true, legally_attackable: true };
  const geography = { read(request) {
    state.geographyRequest = { center: request.center, radius: request.radius };
    const r = { ...header(), geography_complete: true, provinces: provinces.map(p => ({ ...p, occupied_by_hostile: false })), range_edges: mode === 'outsideRouteDetour' ? [[1,2]] : edges };
    if (mode === 'geoDayMismatch') r.day++;
    if (mode === 'duplicateGeo') r.provinces[r.provinces.length - 1] = { ...r.provinces[0] };
    return r;
  } };
  const targets = { read(request) {
    const scope = new Set(request.scope.ids); state.targetScope = [...scope];
    const r = { ...header(), targets_complete: mode !== 'targetIncomplete', sessionId: 'load-1', attacker_eligible: true,
      scope_ids: [...scope], provinces: provinces.map(p => ({ ...p, occupied_by_hostile: scope.has(p.id) && p.occupied_by_hostile })),
      enemies: mode === 'noEnemies' || !scope.has(enemy.province) ? [] : [{ ...enemy, key: { ...enemy.key } }] };
    if (mode === 'ownershipMismatch') r.provinces[0].owned_by_player = false;
    if (mode === 'scopeMismatch') r.scope_ids.pop();
    if (mode === 'outsideOccupation') r.provinces[4].occupied_by_hostile = true;
    if (mode === 'outsideEnemy') r.enemies.push({ ...enemy, province: 5 });
    if (mode === 'fowChanged') state.revision++;
    return r;
  } };
  const route = { status: () => ({}), readRoutes(input) {
    state.routeCalls++; state.goals = [...input.goals];
    const rejection = { goal: 3, origin: 1, offending_province: 4, path_index: 1, path_length: 3,
      flags228: 0x80, flags229: 0, cleanup_confirmed: true, native_success: true, reason: 'chosen_route_non_land',
      enemies: ['must never be copied'], raw_path: Array(10000).fill(4) };
    if (mode === 'routeFailure') return { routes_complete: false, exact_routes: null, poisoned: true, reason: 'Unsafe output cleanup: unreadable node',
      query_diagnostic: { ...rejection, cleanup_confirmed: false }, rejections: Array(20).fill(rejection) };
    const steps = { '1': 0 }, unreachable = [];
    for (const id of input.goals) if (id !== 1) { if (['fortBlocked', 'seaRejected'].includes(mode) && id === 3) unreachable.push(id); else steps[id] = id - 1; }
    if(mode==='outsideRouteDetour'&&steps[2]!==undefined)steps[2]=4;
    if (mode === 'routeMissing') delete steps[2];
    if (mode === 'contextChanged') set(army.add(0x202), 1, 1);
    if (mode === 'routePauseChanged') set(pause.add(0x48), 1, 1);
    return { ...header(), routes_complete: true, unchangedPath: true, exact_routes: { complete: false, path_context: 'native-fort-context', steps },
      queried_goals: [...input.goals], unreachable, rejections: mode === 'seaRejected' ? [rejection] : [], rejection_count: mode === 'seaRejected' ? 1 : 0 };
  } };
  const Process = { arch: 'x64', getCurrentThreadId: () => state.tid,
    findRangeByAddress: p => {
      state.regionQueries++;
      return p.isNull() ? null : { base: ptr(0x100000000n), size: 0x1000000000, protection: state.readable ? 'rw-' : '---' };
    } };
  function NativeFunction(p) {
    assert(p.equals(base.add(0x7e01b0)));
    return argument => { assert(argument.equals(pause)); state.pauseCalls++; return pause.add(0x48).readU8() || !pause.readPointer().equals(pause.add(8).readPointer()) ? 1 : 0; };
  }
  const sandbox = { Process, NativeFunction, ptr, uint64, Date, Uint8Array,
    createGeographyReader: () => geography, createTargetReader: () => targets, createNativeRoutesModule: () => route };
  vm.createContext(sandbox); vm.runInContext(source, sandbox);
  const reader = sandbox.createNativeSnapshot({ base, path: 'C:/work/game-stage/eu4.exe' });
  const input = { world, army, armyId, uiThreadId: 7, sessionId: 'load-1', fow: cert(), getFowState: cert,
    center: 1, radius: 2, currentTarget: null, snapshotId: '123', armyGeneration: '1', resolveEnemyGeneration: () => '9' };
  return { reader, input, state, world, army, pause, set, ptr };
}
let checks = 0;
function test(name, fn) { fn(); checks++; console.log('ok ' + name); }
test('complete composite preserves real data but forbids orders', () => {
  const f = fixture(), r = f.reader.read(f.input);
  assert.equal(r.snapshot_complete, true); assert.equal(r.snapshot.complete, true);
  assert.equal(r.snapshot.snapshot_id, '123'); assert.equal(r.snapshot.army.key.generation, '1');
  assert.equal(r.snapshot.enemies[0].key.generation, '9'); assert.equal(r.snapshot.army.can_accept_orders, false);
  assert.equal(r.snapshot.routes.complete, true); assert.equal(r.snapshot.routes.snapshot_id, '123');
  assert.deepEqual(f.state.goals, [1, 2, 3]); assert.equal(r.orders_permitted, false); assert(f.state.pauseCalls > 1);
});
test('geographic preview includes fort-blocked target while route excludes it', () => {
  const f = fixture('fortBlocked'), r = f.reader.read(f.input);
  assert.equal(r.snapshot_complete, true); assert(r.range.includes(3)); assert.equal(r.snapshot.routes.steps['3'], undefined);
  assert.equal(r.snapshot.provinces.find(p => p.id === 3).occupied_by_hostile, true);
});
test('current target and fixed return center are covered outside small radius', () => {
  const f = fixture(); f.input.center = 5; f.input.radius = 0; f.input.currentTarget = { province: 4 };
  const r = f.reader.read(f.input); assert.equal(r.snapshot_complete, true); assert.deepEqual(f.state.goals, [5, 1, 4]);
});
for (const mode of ['geoDayMismatch', 'duplicateGeo', 'targetIncomplete', 'ownershipMismatch', 'fowChanged', 'routeMissing', 'contextChanged', 'routePauseChanged', 'scopeMismatch', 'outsideOccupation', 'outsideEnemy'])
  test(mode + ' emits no partial snapshot', () => {
    const f = fixture(mode), r = f.reader.read(f.input); assert.equal(r.snapshot_complete, false); assert.equal(r.snapshot, null);
  });
test('bound route goals reject before any native route calls', () => {
  const f = fixture('overflow', 600); f.input.radius = 600;
  const r = f.reader.read(f.input); assert.equal(r.snapshot_complete, false); assert.match(r.reason, /Too many route goals/); assert.equal(f.state.routeCalls, 0);
});
test('native pause result reflects request vector even with force byte clear', () => {
  const f = fixture(); f.set(f.pause, f.ptr(0x260000000n)); f.set(f.pause.add(8), f.ptr(0x260000008n));
  const r = f.reader.read(f.input); assert.equal(r.snapshot_complete, true); assert.equal(r.snapshot.paused, true);
});
test('destination comes from validated path tail, combat/retreat/lock are separate', () => {
  const f = fixture(), node = f.ptr(0x270000000n); f.set(node, 4, 4); f.set(f.army.add(0x100), node); f.set(f.army.add(0x108), node); f.set(f.army.add(0x110), 1, 4);
  f.set(f.army.add(0xc0), f.ptr(0x280000000n)); f.set(f.army.add(0x204), 1, 1); f.set(f.army.add(0x202), 1, 1);
  const r = f.reader.read(f.input); assert.equal(r.snapshot_complete, true);
  assert.equal(r.snapshot.army.destination, 4); assert.equal(r.snapshot.army.in_battle, true); assert.equal(r.snapshot.army.retreating, true); assert.equal(r.snapshot.army.movement_locked, true);
});
test('explicit prototype generation policy is required if no enemy resolver', () => {
  const f = fixture(); delete f.input.resolveEnemyGeneration;
  assert.equal(f.reader.read(f.input).snapshot_complete, false);
  f.input.sessionScopedIds = true; const r = f.reader.read(f.input);
  assert.equal(r.snapshot_complete, true); assert.equal(r.snapshot.enemies[0].key.generation, '0'); assert.match(r.evidence.generation, /reuse unverified/);
  delete f.input.armyGeneration; assert.equal(f.reader.read(f.input).snapshot_complete, false);
});
test('UI thread and active daily-update boundaries reject before readers', () => {
  const f = fixture(); f.state.tid = 8; assert.equal(f.reader.read(f.input).snapshot_complete, false);
  f.state.tid = 7; f.set(f.world.add(0x1e10), 1, 1); assert.equal(f.reader.read(f.input).snapshot_complete, false); assert.equal(f.state.routeCalls, 0);
});
test('route failure surfaces concise reason/quarantine without partial data', () => {
  const f = fixture('routeFailure'), r = f.reader.read(f.input);
  assert.equal(r.snapshot_complete, false); assert.equal(r.snapshot, null); assert.equal(r.phase, 'routes');
  assert.equal(r.route_diagnostic.poisoned, true); assert.match(r.reason, /Unsafe output cleanup/);
  assert.equal(r.route_diagnostic.reason, 'Unsafe output cleanup: unreadable node');
  assert.equal(r.route_diagnostic.query.goal, 3); assert.equal(r.route_diagnostic.query.offending_province, 4);
  assert.equal(r.route_diagnostic.query.cleanup_confirmed, false); assert.equal(r.route_diagnostic.rejections.length, 8);
  assert.equal(r.route_diagnostic.query.enemies, undefined); assert.equal(r.route_diagnostic.query.raw_path, undefined);
  assert.equal(r.route_diagnostic.rejections[0].enemies, undefined);
  assert.equal(r.provinces, undefined); assert.equal(r.enemies, undefined);
});
test('non-land native selected route is excluded with diagnostics, geographic range and other candidates retained', () => {
  const f = fixture('seaRejected'), r = f.reader.read(f.input);
  assert.equal(r.snapshot_complete, true); assert.equal(r.snapshot.routes.steps['3'], undefined);
  assert.equal(r.snapshot.routes.steps['2'], 1); assert(r.range.includes(3)); assert.equal(r.orders_permitted, false);
  assert.equal(r.evidence.route_rejections[0].goal, 3); assert.equal(r.evidence.route_rejections[0].flags228, 0x80);
  assert.equal(r.evidence.route_rejection_count, 1); assert.equal(r.evidence.route_rejections[0].raw_path, undefined);
  assert.match(r.evidence.route_admissibility, /alternative land route may exist/);
});
test('readable regions are reused only within one synchronous snapshot', () => {
  const f=fixture(), first=f.reader.read(f.input);
  assert.equal(first.snapshot_complete,true);
  assert.equal(first.evidence.memory_queries.region_queries,1);
  assert(first.evidence.memory_queries.readable_calls>10);
  const before=f.state.regionQueries;
  assert.equal(f.reader.read(f.input).snapshot_complete,true);
  assert.equal(f.state.regionQueries,before+1,'a new snapshot must query memory protections again');
});
test('changed protection after successful snapshot cannot reuse old readable cache', () => {
  const f=fixture(); assert.equal(f.reader.read(f.input).snapshot_complete,true);
  f.state.readable=false; const blocked=f.reader.read(f.input);
  assert.equal(blocked.snapshot_complete,false);assert.match(blocked.reason,/Unreadable snapshot/);
  f.state.readable=true;assert.equal(f.reader.read(f.input).snapshot_complete,true,'failure cleanup retires cached regions too');
});
test('phase timing fields exist on both successful and failed operations', () => {
  const f=fixture(), result=f.reader.read(f.input), timing=result.evidence.timing_ms;
  for(const phase of ['entry','geography','targets','composition','routes','final','total'])
    assert(Number.isFinite(timing[phase])&&timing[phase]>=0,phase);
  const failed=fixture('targetIncomplete');const error=failed.reader.read(failed.input);
  assert.equal(error.snapshot_complete,false);assert(Number.isFinite(error.evidence.timing_ms.total));
  assert(Number.isFinite(error.evidence.memory_queries.region_queries));
});
test('scoped geographic membership does not truncate independent actual movement detours', () => {
  const f=fixture('outsideRouteDetour');f.input.radius=1;
  const r=f.reader.read(f.input);assert.equal(r.snapshot_complete,true);
  assert.deepEqual(f.state.geographyRequest,{center:1,radius:1});
  assert.deepEqual(Array.from(r.range),[1,2]);assert.equal(r.snapshot.provinces.length,5);
  assert.equal(r.snapshot.routes.steps[2],4,'native route can take four steps via provinces outside geographic radius1');
  assert.equal(r.snapshot.routes.complete,true);
});
test('target scan uses exact geographic membership and drops a previous enemy that moved outside', () => {
  const f=fixture();f.input.center=5;f.input.radius=0;f.input.currentTarget={province:2};
  const r=f.reader.read(f.input);assert.equal(r.snapshot_complete,true);
  assert.deepEqual(f.state.targetScope,[5]);assert.equal(r.snapshot.enemies.length,0);
  assert.equal(r.snapshot.provinces.find(p=>p.id===3).occupied_by_hostile,false);
  assert(f.state.goals.includes(2),'old target route remains independently covered for cancellation decisions');
});
console.log(`${checks} composite snapshot tests passed`);
