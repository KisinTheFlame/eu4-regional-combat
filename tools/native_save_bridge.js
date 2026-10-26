/* Composable native save/load bridge for approved EXE SHA256 97dd63a8...49d5e.
 * No pump, pin, RPC, game writes or auto-install. Host owns lifetime and hashing.
 */
'use strict';
function createNativeSaveBridge(base, options) {
  if (Process.arch !== 'x64' || !options || typeof options.freeze !== 'function' ||
      typeof options.emit !== 'function' || typeof options.sessionPrefix !== 'string' || !options.sessionPrefix || options.sessionPrefix.length > 128)
    throw Error('Invalid save bridge options');
  const prefixes = [
    [0x5cbde0,'48 89 5c 24 10 57 48 83 ec 20 48 8b f9 e8 be 49'],
    [0x5c6500,'48 89 5c 24 10 48 89 74 24 18 57 41 54 41 55 41'],
    [0x5c7ac0,'48 89 5c 24 18 48 89 74 24 20 57 41 54 41 55 41'],
    [0x1715bb0,'48 89 5c 24 08 48 89 74 24 10 48 89 7c 24 20 55'],
    [0x19f66c0,'48 89 5c 24 08 57 48 83 ec 20 48 8b f9 48 8b 0d'],
    [0x1a5ed40,'48 83 ec 28 41 b8 02 00 00 00 ff 15 90 76 10 00'],
    [0x19f7530,'48 83 ec 28 e8 37 38 00 00 48 85 c0 74 09 48 8b'],
    [0x5cdc60,'48 89 5c 24 18 55 56 57 48 8b ec 48 81 ec 80 00']
  ];
  const at = n => base.add(n), stacks = new Map(), hooks = [];
  let active=0, started=false, stopping=false, stopped=false, sequence=0, epoch=0, lastError=null;
  let disposal=null, resolveDispose=null, rejectDispose=null, scheduled=false;
  const session = () => options.sessionPrefix + '/load/' + epoch;
  const kernel = Process.getModuleByName('kernel32.dll');
  const createEvent = new NativeFunction(kernel.getExportByName('CreateEventW'), 'pointer', ['pointer','int','int','pointer']);
  const waitEvents = new NativeFunction(kernel.getExportByName('WaitForMultipleObjects'), 'uint32', ['uint32','pointer','int','uint32']);
  const closeHandle = new NativeFunction(kernel.getExportByName('CloseHandle'), 'int', ['pointer']);
  const bindingTimeout = options.bindingTimeoutMs === undefined ? 5000 : options.bindingTimeoutMs;
  if(!Number.isInteger(bindingTimeout)||bindingTimeout<100||bindingTimeout>10000)throw Error('Invalid binding timeout');
  const eventNamespace = 'Local\\RC_' + Process.id + '_' + Date.now() + '_' + Math.random().toString(16).slice(2);
  const realDirectory = new NativeFunction(at(0x19f7530), 'pointer', ['pointer']);
  function readable(p,n) {
    if (p.isNull() || !Number.isSafeInteger(n) || n<0 || n>65536) throw Error('Invalid save read');
    const end=p.add(n); if(n && end.compare(p)<=0)throw Error('Overflow');
    for(let c=p;c.compare(end)<0;) {
      const r=Process.findRangeByAddress(c);if(!r||!r.protection.includes('r'))throw Error('Unreadable save data');
      const next=r.base.add(r.size);if(next.compare(c)<=0)throw Error('Invalid memory range');c=next.compare(end)<0?next:end;
    }
  }
  function string(p, wide=false) {
    const stride=wide?2:1;
    for(let n=0;n<4096;n++) {
      readable(p.add(n*stride),stride);
      if(p.add(n*stride).readU8()===0 && (!wide || p.add(n*stride+1).readU8()===0))
        return n ? (wide?p.readUtf16String(n):p.readUtf8String(n)) : '';
    }
    throw Error('Save path too long');
  }
  function engineString(p) {
    readable(p,32);const n=Number(p.add(16).readU64().toString()),cap=Number(p.add(24).readU64().toString());
    if(!Number.isSafeInteger(n)||!Number.isSafeInteger(cap)||n<1||n>4095||cap<n||cap>1048576)throw Error('Engine path bounds');
    const data=cap<=15?p:p.readPointer();readable(data,n+1);
    if(data.add(n).readU8()!==0)throw Error('Unterminated engine path');
    return {text:data.readUtf8String(n),data};
  }
  function world() {
    readable(at(0x233fe78),8);const w=at(0x233fe78).readPointer();
    readable(w.add(0x1dd0),4);readable(w.add(0x1e10),1);
    return {world:w.toString(),day:w.add(0x1dd0).readS32(),daily_updating:w.add(0x1e10).readU8()};
  }
  function emit(event,record,extra={}) {
    try{options.emit(Object.assign({source:'rc-native-save-bridge',event,session_id:record.session_id,
      save_id:record.id,thread_id:record.tid},extra));}catch(e){lastError='Event sink: '+e;}
  }

  function bind(event,record,extra) {
    const handles=[],names=[];
    try {
      for(const outcome of ['ok','fail']) {
        const name=eventNamespace+'_'+record.id+'_'+outcome;
        const handle=createEvent(ptr(0),0,0,Memory.allocUtf16String(name));
        if(handle.isNull())throw Error('Cannot create binding acknowledgement event');
        handles.push(handle);names.push(name);
      }
      const array=Memory.alloc(Process.pointerSize*2);array.writePointer(handles[0]);array.add(Process.pointerSize).writePointer(handles[1]);
      emit(event,record,Object.assign({},extra,{binding:{success_event:names[0],failure_event:names[1],
        deadline_utc_ms:Date.now()+bindingTimeout,timeout_ms:bindingTimeout}}));
      const result=waitEvents(2,array,0,bindingTimeout);
      if(result!==0)throw Error(result===1?'Host rejected save/load binding':'Save/load binding timed out or wait failed');
      return true;
    } finally { for(const handle of handles)closeHandle(handle); }
  }
  function stack() {const tid=Process.getCurrentThreadId();if(!stacks.has(tid))stacks.set(tid,[]);return stacks.get(tid);}
  function ancestor(kind){return [...stack()].reverse().find(r=>r.kind===kind);}
  function sameWorld(record){
    const w=world();
    // A synchronous autosave may be nested inside the daily-update routine.
    // This is save/configuration correlation, not permission to issue orders.
    return Process.getCurrentThreadId()===record.tid && w.world===record.world &&
      w.day===record.day && w.daily_updating===record.daily_updating;
  }
  function clean(){
    if(!stopping||stopped||active||scheduled||!disposal)return;
    scheduled=true;setImmediate(()=>{scheduled=false;if(active||stopped)return;
      try{while(hooks.length){hooks.at(-1).detach();hooks.pop();}Interceptor.flush();stopped=true;resolveDispose(status());}
      catch(e){lastError='Cleanup: '+e;const reject=rejectDispose;disposal=null;reject(Error(lastError));}
    });
  }
  function attach(rva,kind,enter,leave){
    hooks.push(Interceptor.attach(at(rva),{
      onEnter(args){
        ++active;const record={id:++sequence,kind,tid:Process.getCurrentThreadId(),session_id:session(),error:null};
        this.rcSaveRecord=record;stack().push(record);
        try{if(!stopping)enter.call(this,record,args);}catch(e){record.error=String(e);lastError=record.error;}
      },
      onLeave(ret){
        const r=this.rcSaveRecord;
        try{if(!stopping && r)leave.call(this,r,ret);}catch(e){lastError=String(e);if(r)emit('bridge-error',r,{reason:lastError});}
        finally{const s=stack();if(s.at(-1)!==r){lastError='Save nesting mismatch';for(const x of s)x.error=lastError;s.length=0;}else s.pop();
          if(!s.length)stacks.delete(Process.getCurrentThreadId());--active;clean();}
      }
    }));
  }
  function start(){
    if(stopping||stopped)throw Error('Bridge stopping');if(started)return status();
    for(const[rva,hex]of prefixes){const expected=hex.split(' ').map(x=>parseInt(x,16)),b=new Uint8Array(at(rva).readByteArray(expected.length));
      if(expected.some((v,i)=>v!==b[i]))throw Error('Save bridge prefix mismatch '+rva.toString(16));}
    try{
      attach(0x5cbde0,'dispatch',(r,args)=>{
        Object.assign(r,world());r.request=args[0].toString();r.moves=[];r.locals=[];
        if((r.daily_updating!==0&&r.daily_updating!==1)||ancestor('load'))throw Error('Unstable save entry');
        const snapshot=options.freeze({save_id:r.id,session_id:r.session_id,world:r.world,day:r.day,thread_id:r.tid});
        const encoded=JSON.stringify(snapshot);if(!encoded||encoded.length>4000000)throw Error('Invalid frozen config');
        r.snapshot=JSON.parse(encoded);emit('save-start',r,{world:r.world,day:r.day,daily_updating:r.daily_updating});
      },(r,ret)=>{
        const valid=!r.error&&r.session_id===session()&&sameWorld(r)&&ret.toInt32()===0&&r.moves.length===1&&r.locals.length===1;
        const move=valid?r.moves[0]:null;
        if(valid&&move.success&&move.local.success&&move.local.close_success===true&&move.absolute_path)
          bind('save-completed',r,{world:r.world,day:r.day,daily_updating:r.daily_updating,snapshot:r.snapshot,absolute_path:move.absolute_path,
            virtual_path:move.virtual_path,writer_close_verified:true,final_move_verified:true,configuration_frozen:true});
        else emit('save-rejected',r,{reason:r.error||'Save completion evidence incomplete'});
      });
      for(const[rva,kind]of [[0x5c6500,'normal'],[0x5c7ac0,'ironman']])attach(rva,'local',(r,args)=>{
        const d=ancestor('dispatch');r.branch=kind;r.dispatch=d;r.success=false;r.close_success=false;
        if(!d||d.error||d.request!==args[0].toString())throw Error('Uncorrelated local save');d.locals.push(r);
      },(r,ret)=>{r.success=!r.error&&ret.toInt32()===0;});
      attach(0x19f66c0,'close',function(r){
        const local=ancestor('local');if(!local||local.error)return;
        if(this.returnAddress.equals(at(local.branch==='normal'?0x5c6c51:0x5c820f)))r.local=local;
      },(r,ret)=>{if(r.local)r.local.close_success=ret.toInt32()===1;});
      attach(0x1715bb0,'move',function(r,args){
        const local=ancestor('local');if(!local||local.error)return;
        if(!this.returnAddress.equals(at(local.branch==='normal'?0x5c788d:0x5c88f4)))return;
        r.local=local;r.virtual_path=string(args[1]);r.success=false;local.dispatch.moves.push(r);
      },(r,ret)=>{if(r.local)r.success=!r.error&&r.absolute_success===true&&(ret.toUInt32()&255)===1;});
      attach(0x1a5ed40,'absolute-move',function(r,args){
        const move=ancestor('move');if(!move||!move.local||!this.returnAddress.equals(at(0x171614f)))return;
        r.move=move;r.source=string(args[0],true);r.destination=string(args[1],true);
      },(r,ret)=>{if(r.move){r.move.absolute_success=!r.error&&ret.toInt32()===0;r.move.absolute_path=r.destination;}});
      attach(0x5cdc60,'load',(r,args)=>{
        ++epoch;r.session_id=session();r.worldPointer=args[2];r.successPointer=args[1];
        // Invalidate first even when the reader or path is malformed.
        emit('load-start',r,{invalidates_previous_session:true});
        readable(args[0],8);const file=args[0].readPointer(),path=engineString(file.add(0x18));
        const root=realDirectory(path.data);if(root.isNull())throw Error('Loaded path has no mounted real directory');
        r.virtual_path=path.text;r.absolute_path=string(root).replace(/[\\/]$/,'')+'/'+path.text;
        bind('load-path',r,{absolute_path:r.absolute_path,virtual_path:r.virtual_path});
      },(r,ret)=>{
        let ok=!r.error&&r.session_id===session()&&ret.equals(r.successPointer);
        if(ok){readable(r.successPointer,1);const w=world();ok=r.successPointer.readU8()===1&&w.world===r.worldPointer.toString()&&w.daily_updating===0;
          if(ok)emit('load-success',r,{world:w.world,day:w.day,absolute_path:r.absolute_path,virtual_path:r.virtual_path,
            loaded_bytes_digest_verified:false,requires_host_content_binding:true});}
        if(!ok)emit('load-failed',r,{reason:r.error||'Load success/context check failed'});
      });
      Interceptor.flush();started=true;
    }catch(e){lastError='Install: '+e;stopping=true;dispose().catch(()=>{});throw e;}
    return status();
  }
  function status(){return{started,stopping,stopped,safeToUnload:stopped&&hooks.length===0&&active===0,
    hooksRemaining:hooks.length,activeNativeInvocations:active,session_id:session(),lastError};}
  function dispose(){if(stopped)return Promise.resolve(status());if(disposal)return disposal;stopping=true;
    disposal=new Promise((resolve,reject)=>{resolveDispose=resolve;rejectDispose=reject;});clean();return disposal;}
  return Object.freeze({start,status,dispose});
}

