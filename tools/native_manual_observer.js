/* Passive local-order source observer; staged build only. No native calls/writes/replacement.
 * Baseline SHA256:97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e.
 * Logs candidates, NOT a production manual-order classifier. Host performs attach.
 * Test paused right-click movement, shift queue, own-province stop, then hands-off days.
 */
'use strict';
const modules = Process.enumerateModules().filter(m => {
  const p = m.path.replace(/\\/g, '/').toLowerCase();
  return p.includes('/work/game-stage/') && p.endsWith('/eu4.exe');
});
if (Process.arch !== 'x64' || modules.length !== 1) throw Error('Expected staged x64 EU4');
const mod = modules[0], at = n => mod.base.add(n), hooks = [];
const prefixes = [[0xd429e0, '44 88 4c 24 20 44 88 44 24 18 48 89 54 24 10 55'],
 [0x14ca2d0, '48 89 5c 24 08 57 48 83 ec 20 48 83 79 58 00 48']];
for (const [a, s] of prefixes) {
 const want = s.split(' ').map(x => parseInt(x, 16)), got = new Uint8Array(at(a).readByteArray(want.length));
 if (want.some((x, i) => x !== got[i])) throw Error('Prefix mismatch ' + a.toString(16));
}
const active = {}, counts = { order: 0, dispatchWithinOrder: 0 };
let seq = 0, logged = 0, disposed = false;
const emit = (event, x) => send(Object.assign({ source: 'rc-manual-observer', event }, x));
function rva(p) { return p.compare(mod.base) >= 0 && p.compare(mod.base.add(mod.size)) < 0 ? p.sub(mod.base).toString() : p.toString(); }
function safe(f) { try { return f(); } catch (e) { return { error: String(e) }; } }
function world() {
 const w = at(0x233fe78).readPointer();
 if (w.isNull()) return { pointer: null };
 const observer = w.add(0x1e66).readU8() === 7 && w.add(0x1e6f).readU8() !== 0;
 return { pointer: w.toString(), day: w.add(0x1dd0).readS32(), dailyUpdating: w.add(0x1e10).readU8(),
  localCountryIndex: w.add(observer ? 0x1e6c : 0x1e64).readS16() };
}
function unit(p) {
 return { pointer: p.toString(), id: p.add(0x20).readU64().toString(), vtable: rva(p.readPointer()),
  verifiedLandType: p.readPointer().equals(at(0x1c42540)), countryIndex: p.add(0xd4).readS16(),
  currentProvince: p.add(0xe8).readPointer().add(0x20).readS32(),
  battle: p.add(0xc0).readPointer().toString(), retreat203: p.add(0x203).readU8(),
  shattered204: p.add(0x204).readU8(), pathCount: p.add(0x110).readS32() };
}
hooks.push(Interceptor.attach(at(0xd429e0), {
 onEnter(args) {
  counts.order++; this.tid = Process.getCurrentThreadId(); this.id = ++seq;
  this.slot = { id: this.id, log: logged < 32, uiWrapperFlag: args[3].toUInt32() & 255, submitted: [] };
  (active[this.tid] || (active[this.tid] = [])).push(this.slot);
  if (!this.slot.log) return;
  logged++;
  emit('order-enter', { id: this.id, tid: this.tid, caller: rva(this.returnAddress),
   world: safe(world), unit: safe(() => unit(args[0])),
   province: safe(() => ({ pointer: args[1].toString(), id: args[1].add(0x20).readS32() })),
   flagR8: args[2].toUInt32() & 255, uiWrapperFlag: this.slot.uiWrapperFlag,
   stack: safe(() => Thread.backtrace(this.context, Backtracer.ACCURATE).slice(0, 12).map(rva)) });
 },
 onLeave(retval) {
  const chain = active[this.tid]; if (chain && chain[chain.length - 1] === this.slot) chain.pop();
  if (this.slot.log) emit('order-leave', { id: this.id, tid: this.tid, resultLowByte: retval.toUInt32() & 255,
   submitted: this.slot.submitted });
 }
}));
hooks.push(Interceptor.attach(at(0x14ca2d0), {
 onEnter(args) {
  const tid = Process.getCurrentThreadId(), chain = active[tid];
  if (!chain || !chain.length) return;
  const slot = chain[chain.length - 1]; counts.dispatchWithinOrder++;
  if (!slot.log || slot.submitted.length >= 16) return;
  const command = args[1];
  const info = safe(() => ({ pointer: command.toString(), vtable: rva(command.readPointer()),
   type44: command.add(0x44).readU32(), cachedArmy: command.add(0x50).readPointer().toString(),
   armyId58: command.add(0x58).readU64().toString(), caller: rva(this.returnAddress),
   verifiedMovement: command.readPointer().equals(at(0x1d1d3f8)),
   verifiedStopType: command.readPointer().equals(at(0x1d1da88)),
   verifiedRetreatType: command.readPointer().equals(at(0x1d1c438)) }));
  this.info = info; this.orderId = slot.id; this.tid = tid;
  slot.submitted.push(info);
  emit('command-dispatch', { orderId: slot.id, tid, uiWrapperFlag: slot.uiWrapperFlag, command: info });
 },
 onLeave(retval) {
  if (!this.info) return;
  this.info.dispatchAccepted = (retval.toUInt32() & 255) !== 0;
  emit('command-dispatch-result', { orderId: this.orderId, tid: this.tid, command: this.info });
 }
}));
rpc.exports = {
 status() { return { counts, logged, disposed, stopped: disposed }; },
 dispose() { if (!disposed) { for (const hook of hooks) hook.detach(); disposed = true; } return { counts, logged, disposed, stopped: disposed }; }
};
emit('ready', { module: mod.path, base: mod.base.toString(), maxOrders: 32,
 note: 'Passive candidate source trace. uiWrapperFlag is not alone proof of a human order.' });
