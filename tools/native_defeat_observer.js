// Passive defeat-only settlement observer for the staged unrestricted EU4 build.
// Host must verify SHA256 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e.
// No NativeFunction, replacement, writes, game calls, or process attachment.
// Captures identity before retreat/deletion. Does not retain dereferenceable Army* after return.
'use strict';
const matches = Process.enumerateModules().filter(m => {
  const p = m.path.replace(/\\/g, '/').toLowerCase();
  return p.includes('/work/game-stage/') && p.endsWith('/eu4.exe');
});
if (Process.arch !== 'x64' || matches.length !== 1) throw Error('Expected staged x64 EU4');
const mod = matches[0], at = n => mod.base.add(n), hooks = [];
const specs = [
  { rva: 0x22bea0, name: 'settlement', prefix: '48 89 5c 24 10 48 89 6c 24 18 48 89 74 24 20 57', callers: [0x22cf62] },
  { rva: 0x22b5a0, name: 'overrun', prefix: '44 88 4c 24 20 48 89 54 24 10 48 89 4c 24 08 55', callers: [0x22b0b4, 0x22b12c, 0x22c007] }
];
for (const s of specs) {
  const want = s.prefix.split(' ').map(x => parseInt(x, 16));
  const got = new Uint8Array(at(s.rva).readByteArray(want.length));
  if (want.some((b, i) => got[i] !== b)) throw Error('Prefix mismatch ' + s.name);
}
let serial = 0, emitted = 0, disposed = false;
const counts = {}, active = {};
const emit = (event, data) => send(Object.assign({ source: 'rc-defeat-observer', event }, data));
function rva(p) { return p.compare(mod.base) >= 0 && p.compare(mod.base.add(mod.size)) < 0 ? p.sub(mod.base).toString() : p.toString(); }
function state() {
  const w = at(0x233fe78).readPointer();
  return w.isNull() ? { world: null } : { world: w.toString(), day: w.add(0x1dd0).readS32(), dailyUpdating: w.add(0x1e10).readU8() };
}
function side(p) {
  const out = { pointer: p.toString(), count: p.add(0xf8).readS32(), members: [], complete: false };
  if (out.count < 0 || out.count > 1024) return out;
  let node = p.add(0xe8).readPointer();
  const seen = new Set();
  while (!node.isNull()) {
    const key = node.toString();
    if (seen.has(key) || seen.size >= 1024) return out;
    seen.add(key);
    const u = node.readPointer(), vt = u.readPointer();
    out.members.push({ pointer: u.toString(), id: u.add(0x20).readU64().toString(),
      id20: u.add(0x20).readU32(), id24: u.add(0x24).readU32(),
      vtable: rva(vt), verifiedLandType: vt.equals(at(0x1c42540)),
      battle: u.add(0xc0).readPointer().toString(), retreat203: u.add(0x203).readU8(),
      shattered204: u.add(0x204).readU8(), flag205: u.add(0x205).readU8() });
    node = node.add(0x10).readPointer();
  }
  out.complete = out.members.length === out.count;
  return out;
}
for (const s of specs) hooks.push(Interceptor.attach(at(s.rva), {
  onEnter(args) {
    this.tid = Process.getCurrentThreadId();
    const chain = active[this.tid] || (active[this.tid] = []);
    this.id = ++serial; this.parent = chain.length ? chain[chain.length - 1] : null;
    chain.push(this.id); counts[s.name] = (counts[s.name] || 0) + 1;
    this.log = emitted < 48;
    if (!this.log) return;
    emitted++;
    try {
      const battle = args[0], win = args[1], lose = args[2], winnerIndex = args[3].toUInt32() & 255;
      const side0 = battle.add(0x20).readPointer(), side1 = battle.add(0x28).readPointer();
      const losing = side(lose), winning = side(win);
      const alreadySettled = battle.add(0x44).readU8();
      const sidesMatch = winnerIndex <= 1 && win.equals(winnerIndex === 0 ? side0 : side1) && lose.equals(winnerIndex === 0 ? side1 : side0);
      const callerKnown = s.callers.some(a => this.returnAddress.equals(at(a)));
      emit(s.name + '-enter', { id: this.id, parentSettlement: this.parent, tid: this.tid,
        caller: rva(this.returnAddress), callerKnown, state: state(), battle: battle.toString(),
        battleId: battle.add(0x14).readU32(), battleVtable: rva(battle.readPointer()),
        alreadySettled, winnerIndex, sidesMatch, losing, winning,
        landCandidate: alreadySettled === 0 && callerKnown && sidesMatch && losing.complete && losing.members.length > 0 && losing.members.every(u => u.verifiedLandType),
        stack: Thread.backtrace(this.context, Backtracer.ACCURATE).slice(0, 8).map(rva) });
    } catch (e) { emit(s.name + '-read-error', { id: this.id, error: String(e) }); }
  },
  onLeave() {
    const chain = active[this.tid];
    if (chain && chain[chain.length - 1] === this.id) chain.pop();
    if (this.log) emit(s.name + '-leave', { id: this.id, tid: this.tid });
  }
}));
rpc.exports = {
  status() { return { counts, emitted, stopped: disposed, disposed }; },
  dispose() { if (!disposed) { for (const h of hooks) h.detach(); disposed = true; } return { counts, emitted, stopped: disposed, disposed }; }
};
emit('ready', { module: mod.path, base: mod.base.toString(), hooks: specs.map(s => s.name), maxEvents: 48 });
