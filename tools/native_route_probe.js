/* Opt-in native route-query proof. Uses actual selected army, ordinary policy.
 * Does not submit orders, change army fields, or persist anything.
 * Must be hosted with exact approved EXE verification and disposal protocol.
 */
'use strict';
const mods = Process.enumerateModules().filter(m => m.path.replace(/\\/g, '/').toLowerCase() === PROBE_CONFIG.path.replace(/\\/g, '/').toLowerCase());
if (Process.arch !== 'x64' || mods.length !== 1 || !PROBE_CONFIG.path.replace(/\\/g, '/').includes('/work/game-stage/')) throw Error('Isolated target mismatch');
const mod = mods[0], at = r => mod.base.add(r);
for (const [r, hex] of [
  [0x96c520, '4c 89 4c 24 20 48 89 54 24 10 48 89 4c 24 08 55'],
  [0x17394f0, 'e9 2b 45 02 00 cc cc cc cc cc cc cc cc cc cc cc'],
  [0x1450660, '48 89 5c 24 08 88 54 24 10 55 56 57 41 54 41 55']
]) {
  const wanted = hex.split(' ').map(x => parseInt(x, 16));
  const actual = new Uint8Array(at(r).readByteArray(wanted.length));
  if (wanted.some((x, i) => x !== actual[i])) throw Error('Prefix mismatch: ' + r.toString(16));
}
const query = new NativeFunction(at(0x96c520), 'uint8', ['pointer','pointer','pointer','pointer','pointer','pointer','uint64','pointer']);
const freeNode = new NativeFunction(at(0x17394f0), 'void', ['pointer','uint64']);
const update = at(0x1450660);
const original = new NativeFunction(update, 'void', ['pointer','uint8']);
const policy = Memory.alloc(8); policy.writePointer(at(0x1c3af98));
const opts = Memory.alloc(0x48); opts.writeByteArray(new Array(0x48).fill(0));
// Match D5D680 replace-from-current, not its append-from-tail (+09=1) branch.
opts.add(8).writeU8(1); opts.add(12).writeS32(-1);
opts.add(0x14).writeU64(uint64('0x2d2d2d'));
let stopped = false, pumping = false, job = null, uiThread = null;
function readList(list) {
  const n = list.add(0x10).readS32();
  if (n < 0 || n > 50000) throw Error('Path count invalid');
  const ids = [], pointers = new Set(); let node = list.readPointer(), previous = ptr(0);
  for (let i=0; i<n; i++) {
    if (node.isNull() || pointers.has(node.toString()) || !node.add(8).readPointer().equals(previous)) throw Error('Path links invalid');
    pointers.add(node.toString()); ids.push(node.readS32()); previous = node; node = node.add(0x10).readPointer();
  }
  if (!node.isNull() || !list.add(8).readPointer().equals(previous)) throw Error('Path tail invalid');
  return ids;
}
function releaseList(list) {
  // Validate full chain first; never free a partially understood list.
  readList(list);
  let node = list.readPointer();
  while (!node.isNull()) { const next = node.add(0x10).readPointer(); freeNode(node, 0x20); node = next; }
  list.writeByteArray(new Array(0x18).fill(0));
}
function run(panel, ids) {
  const army = panel.add(0x40).readPointer();
  if (army.isNull() || !army.readPointer().equals(at(0x1c42540))) throw Error('Select one land army');
  const world = at(0x233fe78).readPointer();
  const tagOffset = world.add(0x1e66).readU8() === 7 && world.add(0x1e6f).readU8() !== 0 ? 0x1e68 : 0x1e60;
  if (!army.add(0xd0).readU64().equals(world.add(tagOffset).readU64())) throw Error('Not the active player army');
  const map = at(0x233fed8).readPointer(), first = map.add(0x6f0).readPointer(), end = map.add(0x6f8).readPointer();
  const bytes = Number(end.sub(first).toString());
  if (first.isNull() || bytes <= 0 || bytes % 0x2e10 || bytes/0x2e10 > 50000) throw Error('Province vector invalid');
  const provinceMap = new Map();
  for(let i=0;i<bytes/0x2e10;i++) { const p=first.add(i*0x2e10); provinceMap.set(p.add(0x20).readS32(),p); }
  const origin=army.add(0xe8).readPointer(), before=readList(army.add(0x100));
  const identity=army.add(0x20).readU64().toString(), results=[];
  for(const id of ids) {
    const goal=provinceMap.get(id); if (!goal) throw Error('Unknown province '+id);
    const list=Memory.alloc(0x18); list.writeByteArray(new Array(0x18).fill(0));
    try {
      const ok=query(policy,army,origin,goal,list,opts,0,ptr(0)) !== 0;
      const path=readList(list);
      if (ok && !goal.equals(origin) && (!path.length || path[path.length-1] !== id)) throw Error('Successful route has wrong endpoint');
      results.push({province:id,reachable:ok,steps:ok?path.length:null,path});
    } finally { releaseList(list); }
  }
  const after=readList(army.add(0x100));
  if (!origin.equals(army.add(0xe8).readPointer()) || army.add(0x20).readU64().toString()!==identity || JSON.stringify(before)!==JSON.stringify(after)) throw Error('Army changed during query');
  return {armyId:identity,origin:origin.add(0x20).readS32(),tid:uiThread,unchangedPath:true,results};
}
const replacement=new NativeCallback((panel, flag)=>{
  original(panel,flag);
  if(stopped||pumping||!job)return;
  pumping=true; const active=job; job=null; uiThread=Process.getCurrentThreadId();
  try {
    if(active.kind==='dispose') {
      stopped=true; Interceptor.revert(update); active.resolve({stopped:true}); setImmediate(()=>Script.unpin());
    } else { const result=run(panel,active.ids); send({source:'rc-route',event:'queries',...result}); active.resolve(result); }
  } catch(e){ active.reject(Error(String(e))); } finally {pumping=false;}
},'void',['pointer','uint8']);
Interceptor.replace(update,replacement); Script.pin();
function enqueue(kind,ids) {
  if(job||pumping) throw Error('An operation is pending');
  if(stopped) throw Error('Disposed');
  return new Promise((resolve,reject)=>{job={kind,ids,resolve,reject};});
}
rpc.exports={
  query(ids){if(!Array.isArray(ids)||ids.length<1||ids.length>32||ids.some(x=>!Number.isInteger(x)||x<=0))throw Error('Expected 1..32 province IDs');return enqueue('query',ids);},
  dispose(){return stopped?{stopped:true}:enqueue('dispose');},
  status(){return {stopped,pumping,pending:!!job,uiThread};},
  cancelpending(){if(pumping)return {cancelled:false};if(job){job.reject(Error('Cancelled'));job=null;}return {cancelled:true};}
};
send({source:'rc-route',event:'ready',noOrders:true});
