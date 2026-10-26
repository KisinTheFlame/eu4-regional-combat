'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_save_bridge.js'), 'utf8');
function fixture({ badPrefix = false, failAttach = 0 } = {}) {
  const bytes = new Map(), hooks = new Map(), events = [];
  const state = { pins: 0, tid: 7, failDetach: false, pathReads: 0 };
  class Pointer {
    constructor(x) { this.n = x instanceof Pointer ? x.n : BigInt(x); }
    add(x) { return new Pointer(this.n + BigInt(x)); }
    sub(x) { return new Pointer(this.n - (x instanceof Pointer ? x.n : BigInt(x))); }
    compare(x) { return this.n === x.n ? 0 : this.n < x.n ? -1 : 1; }
    equals(x) { return this.n === x.n; }
    isNull() { return this.n === 0n; }
    toString(radix) { return radix ? this.n.toString(radix) : '0x' + this.n.toString(16); }
    toUInt32() { return Number(BigInt.asUintN(32, this.n)); }
    toInt32() { return Number(BigInt.asIntN(32, this.n)); }
    readU8() { return bytes.get(this.n) || 0; }
    readU64() {
      let n = 0n; for (let i = 7; i >= 0; --i) n = n * 256n + BigInt(bytes.get(this.n + BigInt(i)) || 0);
      return { toString: () => n.toString() };
    }
    writePointer(value) { set64(this,value); return this; }
    readPointer() { return new Pointer(this.readU64().toString()); }
    readS32() { return Number(BigInt.asIntN(32, BigInt(this.readU64().toString()))); }
    readByteArray(size) { return Uint8Array.from(Array.from({ length: size }, (_, i) => bytes.get(this.n + BigInt(i)) || 0)).buffer; }
    readUtf16String(size) { return Buffer.from(this.readByteArray(size * 2)).toString('utf16le'); }
    readUtf8String(size) { ++state.pathReads; return Buffer.from(this.readByteArray(size)).toString('utf8'); }
  }
  const ptr = x => new Pointer(x);
  const write = (p, values) => values.forEach((v, i) => bytes.set(p.n + BigInt(i), v));
  const set64 = (p, v) => { let n = v instanceof Pointer ? v.n : BigInt(v); for (let i = 0; i < 8; ++i) { bytes.set(p.n + BigInt(i), Number(n & 255n)); n >>= 8n; } };
  const base = ptr(0x140000000n), world = ptr(0x200000000n), req = ptr(0x210000000n), from = ptr(0x220000000n), to = ptr(0x230000000n);
  for (const [rva, hex] of [
    [0x5cbde0, '48 89 5c 24 10 57 48 83 ec 20 48 8b f9 e8 be 49'],
    [0x5c6500, '48 89 5c 24 10 48 89 74 24 18 57 41 54 41 55 41'],
    [0x5c7ac0, '48 89 5c 24 18 48 89 74 24 20 57 41 54 41 55 41'],
    [0x1715bb0, '48 89 5c 24 08 48 89 74 24 10 48 89 7c 24 20 55'],
    [0x19f66c0,'48 89 5c 24 08 57 48 83 ec 20 48 8b f9 48 8b 0d'],
    [0x1a5ed40,'48 83 ec 28 41 b8 02 00 00 00 ff 15 90 76 10 00'],
    [0x19f7530,'48 83 ec 28 e8 37 38 00 00 48 85 c0 74 09 48 8b'],
    [0x5cdc60,'48 89 5c 24 18 55 56 57 48 8b ec 48 81 ec 80 00']
  ]) write(base.add(rva), hex.split(' ').map(x => parseInt(x, 16)));
  if (badPrefix) write(base.add(0x5cbde0), [0]);
  set64(base.add(0x233fe78), world); set64(world.add(0x1dd0), 123);
  write(req, Array.from(Buffer.from('test-save\0'))); set64(req.add(0x10), 9); set64(req.add(0x18), 15);
  write(from, Array.from(Buffer.from('save games/test-save.tmp\0')));
  write(to, Array.from(Buffer.from('save games/test-save.eu4\0')));
  const rpc = {}; const frozen={version:1,armies:[]};
  const context = vm.createContext({ ptr, base, frozen, events, Memory:{alloc:()=>ptr(0x300000000n),allocUtf16String:()=>ptr(0x310000000n)},
    NativeFunction: function(address){
      if(address==='CreateEventW')return ()=>ptr(17);
      if(address==='WaitForMultipleObjects')return ()=>state.waitResult||0;
      if(address==='CloseHandle')return ()=>1;
      return ()=>ptr(0x260000000n);
    }, Uint8Array, Promise, setImmediate, rpc, send: e => events.push(e),
    Process: { id: 123, pointerSize:8, getModuleByName:()=>({getExportByName:name=>name}), arch: 'x64', getCurrentThreadId: () => state.tid,
      enumerateModules: () => [{ base, size: 0x3000000, path: 'C:\\fixture\\work\\game-stage\\eu4.exe' }],
      findRangeByAddress: p => ({ base: ptr(p.n & ~255n), size: 256, protection: 'rw-' }) },
    Script: { pin() { ++state.pins; }, unpin() { assert.ok(state.pins > 0); --state.pins; } },
    Interceptor: { attach(address, handler) {
      const rva = Number(address.n - base.n); if (rva === failAttach) throw Error('mock attach');
      hooks.set(rva, handler); return { detach() { if (state.failDetach) throw Error('mock detach'); hooks.delete(rva); } };
    }, flush() {} }
  });
  vm.runInContext(source, context); vm.runInContext("var bridge=createNativeSaveBridge(base,{sessionPrefix:'fixture',freeze:()=>frozen,emit:e=>events.push(e)}); bridge.start();",context);
  function enter(rva, args = [req], caller = 0x1234) {
    const invocation = { returnAddress: base.add(caller) }; hooks.get(rva).onEnter.call(invocation, args); return invocation;
  }
  function leave(rva, invocation, result = 0) { hooks.get(rva).onLeave.call(invocation, ptr(result)); }
  return { rpc: context.bridge, frozen, base, world, state, events, hooks, req, from, to, ptr, write, set64, enter, leave };
}
async function main(){
 assert.throws(()=>fixture({badPrefix:true}),/prefix mismatch/);
 const f=fixture();assert.equal(f.hooks.size,7);assert.equal(f.state.pins,0);
 const absoluteFrom=f.ptr(0x240000000n),absoluteTo=f.ptr(0x250000000n);
 f.write(absoluteFrom,Array.from(Buffer.from('C:\\test\\save games\\test.tmp\0','utf16le')));
 f.write(absoluteTo,Array.from(Buffer.from('C:\\test\\save games\\test.eu4\0','utf16le')));
 function run({close=1,move=0,helper=1,result=0,branch='normal',changedDay=false,changeSnapshot=false,dailyUpdating=0,changedDailyFlag=false}={}){
  const local=branch==='normal'?0x5c6500:0x5c7ac0;
  f.write(f.world.add(0x1e10),[dailyUpdating]);
  const d=f.enter(0x5cbde0),l=f.enter(local);
  if(changeSnapshot)f.frozen.armies.push({sentinel:'later'});
  const c=f.enter(0x19f66c0,[f.ptr(5)],branch==='normal'?0x5c6c51:0x5c820f);f.leave(0x19f66c0,c,close);
  const m=f.enter(0x1715bb0,[f.from,f.to],branch==='normal'?0x5c788d:0x5c88f4);
  const a=f.enter(0x1a5ed40,[absoluteFrom,absoluteTo],0x171614f);f.leave(0x1a5ed40,a,move);
  f.leave(0x1715bb0,m,helper);f.leave(local,l,result);
  if(changedDailyFlag)f.write(f.world.add(0x1e10),[dailyUpdating===0?1:0]);
  if(changedDay)f.set64(f.world.add(0x1dd0),124);
  f.leave(0x5cbde0,d,result);f.set64(f.world.add(0x1dd0),123);f.write(f.world.add(0x1e10),[0]);return f.events.at(-1);
 }
 let e=run({changeSnapshot:true});assert.equal(e.event,'save-completed');assert.equal(e.snapshot.armies.length,0,'freeze must deep-copy');assert.equal(e.absolute_path,'C:\\test\\save games\\test.eu4');
 f.frozen.armies=[];e=run({branch:'ironman'});assert.equal(e.event,'save-completed');
 e=run({dailyUpdating:1});assert.equal(e.event,'save-completed');assert.equal(e.daily_updating,1,'daily callback can save synchronously');
 for(const options of [{dailyUpdating:2},{dailyUpdating:1,changedDailyFlag:true},{changedDailyFlag:true},{close:0},{move:1},{helper:0},{result:5},{changedDay:true}])assert.equal(run(options).event,'save-rejected');
 f.state.waitResult=258;assert.equal(run().event,'bridge-error');f.state.waitResult=1;assert.equal(run().event,'bridge-error');f.state.waitResult=0;
 const bad=f.enter(0x5cbde0);f.leave(0x5cbde0,bad,0);assert.equal(f.events.at(-1).event,'save-rejected');
 const reader=f.ptr(0x270000000n),file=f.ptr(0x280000000n),pathbuf=f.ptr(0x290000000n),success=f.ptr(0x2a0000000n);
 const virtual='save games/test-save.eu4';f.set64(reader,file);f.set64(file.add(0x18),pathbuf);f.set64(file.add(0x28),Buffer.byteLength(virtual));f.set64(file.add(0x30),63);
 f.write(pathbuf,Array.from(Buffer.from(virtual+'\0')));f.write(f.ptr(0x260000000n),Array.from(Buffer.from('C:\\test\0')));
 const load=f.enter(0x5cdc60,[reader,success,f.world]);assert.equal(f.events.at(-1).event,'load-path');f.write(success,[1]);f.leave(0x5cdc60,load,success);
 assert.equal(f.events.at(-1).event,'load-success');assert.equal(f.events.at(-1).loaded_bytes_digest_verified,false);
 const failed=f.enter(0x5cdc60,[f.ptr(0),success,f.world]);f.leave(0x5cdc60,failed,success);assert.equal(f.events.at(-1).event,'load-failed');
 const active=f.enter(0x5cbde0);let done=false;const pending=f.rpc.dispose().then(()=>done=true);await new Promise(r=>setImmediate(r));assert.equal(done,false);
 f.leave(0x5cbde0,active);await pending;assert.equal(f.rpc.status().safeToUnload,true);assert.equal(f.hooks.size,0);
 const retry=fixture();retry.state.failDetach=true;await assert.rejects(retry.rpc.dispose(),/mock detach/);assert.equal(retry.rpc.status().safeToUnload,false);retry.state.failDetach=false;await retry.rpc.dispose();
 console.log('native_save_bridge: frozen snapshot, close/move correlation, load path and safe cleanup passed');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
