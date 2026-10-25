/* Exercise the actual update/paint functions with a native-panel visibility reset. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function extractFunction(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'Missing function ' + name);
  let cursor = source.indexOf('{', start) + 1, depth = 1;
  for (; depth && cursor < source.length; cursor++) {
    if (source[cursor] === '{') depth++;
    if (source[cursor] === '}') depth--;
  }
  assert.equal(depth, 0);
  return source.slice(start, cursor);
}

for (const file of ['native_settings_probe.js', 'native_settings_module.js']) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'tools', file), 'utf8');
  vm.runInNewContext(`
    const MIN_RADIUS=0, MAX_RADIUS=1000000;
    const RV={show:1,hide:2,enable:3};
    const root={equals(value){return value===this;}};
    const panel={toString(){return 'panel';},add(offset){
      assert.equal(offset,0x38);return {readPointer(){return root;}};
    }};
    const controls={};
    for(const role of ['minus','plus','apply','cancel']) {
      const control={role,visible:1};
      control.button={add(offset){assert.equal(offset,0xc5);return {readU8(){return control.visible;}};}};
      controls[role]=control;
    }
    const owner={panel,root,generation:1,complete:true,selectedKey:null,queue:[],draft:null,
      controls,texts:{title:'title',radius:'radius'},renderedText:{title:'',radius:''}};
    const panels=new Map([['panel',owner]]), visibilityCalls=[], textCalls=[];
    let stopping=false, failTextOnce=false;
    const errors=[];
    const fail=(where,error)=>errors.push({where,error});
    const bind=()=>{},selected=()=>null,emit=()=>{},cancel=()=>{},act=()=>{},finishStop=()=>{};
    function shortText(target,value){
      textCalls.push([target,value]);
      if(failTextOnce){failTextOnce=false;throw Error('text setter failed');}
    }
    function buttonCall(control,slot,target,value){
      if(slot===0x80)return; // Existing enabled-state updates are independent.
      assert.ok(slot===0x88||slot===0x90);
      control.visible=slot===0x88?1:0;visibilityCalls.push([control.role,control.visible]);
    }
    ${extractFunction(source, 'paint')}
    ${extractFunction(source, 'update')}
    update(panel,'test');
    assert.equal(visibilityCalls.length,4,'initial native show must be corrected while closed');
    assert.ok(Object.values(controls).every(c=>c.visible===0));
    assert.equal(textCalls.length,0,'initial empty text needs no native move');
    update(panel,'test');
    assert.equal(visibilityCalls.length,4,'unchanged visibility must not be rewritten');
    controls.minus.visible=1;controls.cancel.visible=1; // Native panel.show after binding.
    update(panel,'test');
    assert.equal(visibilityCalls.length,6,'repeated panel.show must be corrected without opening');
    assert.equal(textCalls.length,0);
    owner.draft={radius:5};update(panel,'test');
    assert.equal(visibilityCalls.length,10);assert.equal(textCalls.length,2);
    update(panel,'test');assert.equal(visibilityCalls.length,10);assert.equal(textCalls.length,2);
    controls.plus.visible=0;update(panel,'test');
    assert.equal(visibilityCalls.length,11,'open editor repairs a hidden child');
    assert.equal(textCalls.length,2,'visibility repair must not rebuild text');
    owner.draft.radius=6;update(panel,'test');
    assert.deepEqual(textCalls[2],['radius','R 6']);assert.equal(textCalls.length,3);
    owner.draft.radius=0;update(panel,'test');assert.equal(textCalls.at(-1)[1],'R 0');
    owner.draft.radius=1000000;update(panel,'test');assert.equal(textCalls.at(-1)[1],'R 1000000');
    owner.draft.radius=7;failTextOnce=true;update(panel,'test');
    assert.equal(errors.length,1);assert.equal(owner.renderedText.radius,'R 1000000');
    update(panel,'test');assert.equal(owner.renderedText.radius,'R 7','failed text write must retry');
    owner.draft=null;update(panel,'test');
    assert.ok(Object.values(controls).every(c=>c.visible===0));
    assert.deepEqual(textCalls.slice(-2),[['title',''],['radius','']]);
    const counts=[visibilityCalls.length,textCalls.length];
    update(panel,'test');assert.deepEqual([visibilityCalls.length,textCalls.length],counts);
  `, { assert });
  console.log(file + ': visibility/text regression passed');
}
