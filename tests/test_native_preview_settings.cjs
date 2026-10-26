/* Execute actual integration functions with fake native state; no attachment. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_range_preview.js'), 'utf8');
function extract(name) {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name);
  let end = source.indexOf('{', start) + 1, depth = 1;
  while (depth && end < source.length) {
    if (source[end] === '{') depth++;
    if (source[end] === '}') depth--;
    end++;
  }
  assert.equal(depth, 0);
  return source.slice(start, end);
}
const functions = ['armyId', 'reconcileSettings', 'expectSettings', 'disposeSettingsOnUi', 'finishDispose'].map(extract).join('\n');
vm.runInNewContext(`
  let live={identity:'army:1',intent:{army:'0x10',armyId:'0xabc',centerProvinceId:149,radius:5,draft:true}};
  let settingsUI={}, settingsRevision=0,settingsIntent=null,settingsFingerprint=null,stopped=false;
  let managerReplaced=false,updateReplaced=true,settingsFactoryUnconfirmed=false;
  const settingsEvents=[],events=[],order=[],hooks=[];
  const settingsSnapshot=()=>structuredClone(live);
  let restoreFails=false;
  const disable=reason=>{order.push('restore');if(restoreFails)throw Error('restore failed');};
  const send=event=>events.push(event),emit=(event,data)=>events.push({event,...data});
  const updateAddress='update',managerAddress='manager',Interceptor={revert:address=>order.push('revert:'+address)};
  const Script={unpin:()=>order.push('unpin')};
  const setImmediate=callback=>callback();
  ${functions}
  reconcileSettings('panel');
  assert.equal(settingsRevision,1);
  assert.equal(events[0].event,'preview-request');
  const request={revision:1,armyId:'ABC',centerProvinceId:149,radius:5,provinceIds:[149,151]};
  expectSettings(request,'panel',true);
  reconcileSettings('panel');assert.equal(settingsRevision,1,'idle update does not churn revision');
  live.intent.radius=6;
  assert.throws(()=>expectSettings(request,'panel',true),/Stale/,'reject changed state before reconciliation');
  reconcileSettings('panel');assert.equal(settingsRevision,2);
  assert.throws(()=>expectSettings(request,'panel'),/Stale/);
  const current={...request,revision:2,radius:6};
  expectSettings(current,'panel',true);
  assert.throws(()=>expectSettings({...current,radius:5},'panel',true),/scope/);
  assert.throws(()=>expectSettings({...current,centerProvinceId:151},'panel',true),/scope/);
  assert.throws(()=>expectSettings({...current,provinceIds:[151]},'panel',true),/scope/);
  assert.throws(()=>expectSettings({...current,armyId:'def'},'panel'),/Stale/);
  live={identity:'other:2',intent:null};
  reconcileSettings('panel');assert.equal(settingsIntent,null);
  assert.equal(events.at(-1).intent,null,'selection to disabled army restores and clears preview');
  assert.throws(()=>expectSettings(current,'panel'),/Stale/);
  live={identity:'army:1',intent:{army:'0x10',armyId:'0xabc',centerProvinceId:149,radius:5,draft:false}};
  reconcileSettings('panel');
  assert.equal(events.at(-1).intent.draft,false,'cancel may request committed enabled scope after restore');
  restoreFails=true;live.intent.radius=7;
  assert.throws(()=>reconcileSettings('panel'),/restore failed/);
  assert.equal(settingsIntent,null,'failed restore cannot authorize a new enable');
  assert.equal(settingsFingerprint,null);
  restoreFails=false;reconcileSettings('panel');assert.equal(settingsIntent.radius,7);

  order.length=0;
  settingsUI={disposeOnUi(){order.push('module-dispose');return {stopped:false,safeToUnload:false,remainingBindings:1};}};
  hooks.push({detach(){order.push('detach-renderer');}});
  assert.throws(()=>finishDispose({}),/cleanup unconfirmed/);
  assert.deepEqual(order,['module-dispose']);assert.equal(stopped,false);assert.equal(hooks.length,1);
  settingsUI={disposeOnUi(){order.push('module-dispose');return {stopped:true,safeToUnload:true};}};
  order.length=0;managerReplaced=true;finishDispose({restorationSuccessful:true});
  assert.deepEqual(order,['module-dispose','detach-renderer','revert:update','revert:manager','unpin']);
  assert.equal(managerReplaced,false);
  assert.equal(stopped,true);
  settingsUI=null;expectSettings(undefined,'panel',true);
`, {assert, structuredClone});
console.log('preview settings guards and disposal tests passed');
vm.runInNewContext(`
  let visible=1, rootValid=true, armyReads=0;
  const pointer=value=>({equals(other){return value===other;}}),at=value=>value;
  const root={toString(){return 'root';},readPointer(){return pointer(rootValid?0x1d926b0:0);},add(offset){
    if(offset===0x30)return {readPointer(){return pointer(0x1d929d0);}};
    assert.equal(offset,0xf5);return {readU8(){return visible;}};
  }};
  const army={isNull(){return false;},toString(){return 'army';},add(offset){assert.equal(offset,0x20);return {readU64(){return {toString(){return 'abc';}};}};}};
  const panel={toString(){return 'panel';},readPointer(){return pointer(0x1d87088);},add(offset){
    if(offset===0x38)return {readPointer(){return root;}};
    assert.equal(offset,0x40);armyReads++;return {readPointer(){return army;}};
  }};
  const owner={panel:'panel',root:'root',complete:true,generation:1,draft:{key:'army:abc',radius:6,centerProvinceId:149}};
  let owners=[owner],currentPanel=panel;
  const settingsUI={status(){return {panels:owners,states:[['army:abc',{enabled:true,radius:5,centerProvinceId:149}]]};}};
  const pumped=[],pump=(p,hidden)=>pumped.push({panel:p,hidden});
  ${extract('armyId')}
  ${extract('panelVisible')}
  ${extract('settingsSnapshot')}
  ${extract('pumpClosedSettings')}
  assert.equal(settingsSnapshot(panel).intent.radius,6);
  pumpClosedSettings();assert.equal(pumped.length,0,'visible update owns normal pumping');
  visible=0;armyReads=0;
  assert.equal(settingsSnapshot(panel).intent,null,'hidden root clears preview despite non-null army');
  assert.equal(armyReads,0);
  pumpClosedSettings();assert.equal(pumped.length,1);assert.equal(pumped[0].hidden,true);
  owners=[];rootValid=false;
  pumpClosedSettings();assert.equal(currentPanel,null,'retired panel never dereferenced');
  assert.equal(pumped[1].panel,null,'cleanup still pumps after destruction');
  assert.equal(settingsSnapshot(null).intent,null);
`, {assert});
vm.runInNewContext(`
  let stopped=false,pumping=false,uiThread=7,worldReady=false,installationError=null;
  const uiWorldReady=()=>worldReady;
  const Process={getCurrentThreadId:()=>7},calls=[],queue=[{kind:'dispose',resolve:x=>calls.push('resolved'),reject:e=>{throw e;}}];
  const settingsUI={suspendOnUi:()=>calls.push('suspend'),update:()=>calls.push('update')};
  const reconcileSettings=()=>calls.push('reconcile'),run=()=>{calls.push('dispose');return {};},error=()=>{};
  ${extract('pump')}
  pump('hidden-panel',true);
  assert.deepEqual(calls,[],'daily update defers all GUI/native work');
  assert.equal(queue.length,1,'daily update preserves pending dispose');
  worldReady=true;
  pump('hidden-panel',true);
  assert.deepEqual(calls,['suspend','reconcile','dispose','resolved']);
  assert.equal(queue.length,0);assert.equal(pumping,false);
`, {assert});
console.log('closed panel visibility, lifetime and cleanup pumping tests passed');
vm.runInNewContext(`
  let daily=1,worldNull=false,readFails=false;
  const error=()=>{};
  const at=offset=>{assert.equal(offset,0x233fe78);return {readPointer(){
    if(readFails)throw Error('unreadable');
    return {isNull:()=>worldNull,add(offset){assert.equal(offset,0x1e10);return {readU8:()=>daily};}};
  }};};
  ${extract('uiWorldReady')}
  assert.equal(uiWorldReady(),false);daily=0;assert.equal(uiWorldReady(),true);
  worldNull=true;assert.equal(uiWorldReady(),false);
  worldNull=false;readFails=true;assert.equal(uiWorldReady(),false);
`,{assert});
for(const failure of ['manager','module-cleanup','hook-cleanup','factory','renderer']) {
  vm.runInNewContext(`
    let updateReplaced=false,managerReplaced=false,installationReady=false,installationError=null;
    let settingsFactoryUnconfirmed=false,settingsUI=null,stopped=false;
    const settingsEnabled=true,settingsEvents=[],hooks=[],order=[],mod={},emitted=[];
    let cleanupAllowed=failure!=='module-cleanup',detachAllowed=failure!=='hook-cleanup';
    const updateAddress='ui',managerAddress='manager',updateReplacement={},managerReplacement={};
    const emit=(event,data)=>emitted.push({event,...data}),send=()=>{};
    const Script={unpin:()=>order.push('unpin')},setImmediate=fn=>fn();
    function installRendererHooks(){hooks.push({detach(){order.push('detach');if(!detachAllowed)throw Error('detach refused');}});if(failure==='renderer')throw Error('attach failed');}
    function createSettingsUI(){if(failure==='factory')throw Error('unknown factory cleanup');return {disposeOnUi(){order.push('module');return {stopped:cleanupAllowed,safeToUnload:cleanupAllowed};}};}
    const Interceptor={replace(address){order.push('replace:'+address);if(address==='manager')throw Error('manager install failed');},revert(address){order.push('revert:'+address);}};
    ${extract('disposeSettingsOnUi')}
    ${extract('finishDispose')}
    ${extract('install')}
    assert.equal(install(),false);assert.equal(installationReady,false);
    assert.ok(installationError);
    assert.equal(emitted.at(-1).event,'installation-failed');
    if(failure==='manager'||failure==='renderer') {
      assert.equal(stopped,true);assert.equal(updateReplaced,false);assert.equal(hooks.length,0);
      assert.equal(order.at(-1),'unpin');assert.equal(emitted.at(-1).retainedPin,false);
    } else {
      assert.equal(stopped,false);assert.ok(!order.includes('unpin'));
      assert.equal(emitted.at(-1).retainedPin,true);
      if(failure!=='factory') {
        assert.equal(updateReplaced,true,'failed rollback retains dispatch for UI cleanup retry');
        cleanupAllowed=true;detachAllowed=true;finishDispose({retry:true});
        assert.equal(stopped,true);assert.equal(updateReplaced,false);assert.equal(order.at(-1),'unpin');
      } else {
        assert.equal(settingsFactoryUnconfirmed,true);
        assert.throws(()=>finishDispose({retry:true}),/factory cleanup unconfirmed/);
      }
    }
  `,{assert,failure});
}
assert.ok(source.indexOf('rpc.exports =') < source.indexOf('if (install())'), 'cleanup RPC must exist before installation');
console.log('daily-update deferral and partial-install rollback tests passed');
vm.runInNewContext(`
  const events=[],failureReasons=[];
  const combatRuntime={boundaryFailure:reason=>failureReasons.push(reason)};
  const Process={getCurrentThreadId:()=>7}, managerDepth=1;
  const emit=(event,data)=>events.push({event,...data});
  const at=()=>({readPointer(){throw Error('No world during fault')}});
  ${extract('forwardOriginal')}
  let calls=0;
  const receiver={toString:()=> '0x123'}, marker=new Error('synthetic forward failure');
  assert.equal(forwardOriginal('ok',()=>{calls++;return 42},receiver,1),42);
  assert.equal(calls,1);assert.equal(events.length,0);
  for(let i=0;i<9;i++) assert.throws(()=>forwardOriginal('manager-update',()=>{calls++;throw marker},receiver,0),e=>e===marker);
  assert.equal(calls,10,'a failed original is never retried');
  assert.equal(events.length,5,'log first three then power-of-two occurrence counts');
  assert.equal(events[0].threadId,7);assert.equal(events[0].receiver,'0x123');
  assert.equal(events[0].world.unreadable,true);assert.equal(events[0].count,1);
  assert.equal(failureReasons.length,9,'every failure remains visible to runtime fault boundary');
`,{assert});
assert.match(source,/const forwardOptions = \{ abi: 'win64', scheduling: 'cooperative', exceptions: 'propagate' \}/);
assert.match(source,/new NativeFunction\(updateAddress, 'void', \['pointer', 'uint8'\], forwardOptions\)/);
assert.match(source,/new NativeFunction\(managerAddress, 'void', \['pointer', 'uint8'\], forwardOptions\)/);
console.log('native original forwarding error context, no-retry and bounded logging tests passed');
