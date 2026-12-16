import test from 'node:test';
import assert from 'node:assert/strict';

const keyboard = await import('../apps/web/src/keyboard.ts').catch(() => ({} as any));
const clip = await import('../apps/web/src/clipboard.ts').catch(() => ({} as any));
const wire = await import('../apps/web/src/transport.ts').catch(() => ({} as any));
const key = (key:string, props:Record<string,unknown>={}) => ({key,code:'Key'+key.toUpperCase(),ctrlKey:false,altKey:false,metaKey:false,shiftKey:false,isComposing:false,repeat:false,...props});

test('native paste shortcut defers to one paste event; address never emits remote input', () => {
  assert.equal(typeof keyboard.InputBridge,'function','input bridge is present');
  const out:any[]=[]; const kb=new keyboard.InputBridge((x:unknown)=>out.push(x));
  kb.setFocused(false); kb.input('a','insertText'); kb.paste('secret'); kb.key(key('Enter'), 'down');
  assert.equal(out.length,0); kb.setFocused(true);
  assert.equal(kb.key(key('v',{ctrlKey:true}), 'down'),false); kb.paste('Việt');
  kb.key(key('v',{ctrlKey:true}), 'up');
  assert.deepEqual(out.map(x=>[x.kind,x.text]),[['clipboard.paste','Việt']]);
});

test('composition commits once and same subsequent genuine keystroke still works',()=>{
  assert.equal(typeof keyboard.InputBridge,'function','input bridge is present');
  const out:any[]=[]; const kb=new keyboard.InputBridge((x:unknown)=>out.push(x)); kb.setFocused(true);
  kb.startComposition(); kb.input('Vie','insertCompositionText'); kb.key(key('Process',{isComposing:true}),'down');
  kb.endComposition('Việt'); kb.input('Việt','insertText'); kb.key(key('V'),'down'); kb.input('Việt','insertText');
  assert.deepEqual(out.map(x=>[x.kind,x.text]),[['text','Việt'],['text','Việt']]);
});

test('IME aborts on focus switch; enter and shift+enter retain raw key semantics',()=>{
  assert.equal(typeof keyboard.InputBridge,'function','input bridge is present');
  const out:any[]=[]; const kb=new keyboard.InputBridge((x:unknown)=>out.push(x)); kb.setFocused(true);
  kb.startComposition(); kb.setFocused(false);kb.setFocused(true);kb.endComposition('không');
  for(const shiftKey of [false,true]) for(const a of ['down','up']) kb.key(key('Enter',{code:'Enter',shiftKey}),a);
  assert.deepEqual(out.map(x=>[x.kind,x.action,x.modifiers]),[['key','down',0],['key','up',0],['key','down',8],['key','up',8]]);
});

test('clipboard byte limit and explicit manual fallback on denial',async()=>{
  assert.equal(typeof clip.copyFromGesture,'function','gesture-only copy is present');
  assert.equal(clip.withinTextLimit('é'.repeat(32768)),true);
  assert.equal(clip.withinTextLimit('é'.repeat(32769)),false);
  let request=0, called=0; const result=await clip.copyFromGesture(async()=>{request++;return 'thử';},()=>true,()=>{called++;return Promise.reject(new Error('denied'))});
  assert.equal(called,1); assert.equal(request,1); assert.deepEqual(result,{mode:'manual',text:'thử'});
  assert.deepEqual(await clip.copyFromGesture(async()=>null,()=>true,undefined),{mode:'empty'});
  assert.deepEqual(await clip.copyFromGesture(async()=>'stale',()=>false,undefined),{mode:'stale'});
});

test('letterbox maps normalized CSS coordinates without DPR; rejects empty margins',()=>{
  assert.equal(typeof wire.imagePoint,'function','image coordinates are present');
  const rect={left:10,top:20,width:100,height:100};
  assert.deepEqual(wire.imagePoint(rect,200,100,60,70),{x:0.5,y:0.5});
  assert.equal(wire.imagePoint(rect,200,100,60,25),null);
  assert.deepEqual(wire.imagePoint(rect,200,100,110,95,true),{x:1,y:1});
});

test('tab/generation/resize changes drop old frames; retries are bounded',()=>{
  assert.equal(typeof wire.acceptsFrame,'function','frame gate is present');
  const h={generation:2,tabId:'a',viewportSeq:2,frameSeq:3,width:600,height:400};
  const view={generation:2,activeTabId:'a',viewportSeq:2,width:600,height:400};
  assert.equal(wire.acceptsFrame(view,h,2),true);
  for(const bad of [{tabId:'b'},{generation:1},{viewportSeq:1},{frameSeq:2}]) assert.equal(wire.acceptsFrame(view,{...h,...bad},2),false);
  const waits=Array.from({length:15},(_,i)=>wire.retryDelay(i));assert.equal(waits[0]>0,true); assert.equal(waits.at(-1),null);
});

test('binary header is big-endian length + strict metadata + JPEG, no huge allocation',()=>{
  assert.equal(typeof wire.decodeFrame,'function','binary decoder is present');
  const h={generation:4,tabId:'a',viewportSeq:1,frameSeq:3,width:600,height:400};
  const b=new TextEncoder().encode(JSON.stringify(h)),v=new Uint8Array(4+b.length+4);
  new DataView(v.buffer).setUint32(0,b.length);v.set(b,4);v.set([255,216,255,217],4+b.length);
  assert.deepEqual(wire.decodeFrame(v.buffer)?.header,h);
  assert.equal(wire.decodeFrame(new ArrayBuffer(2)),null);assert.equal(wire.decodeFrame(new ArrayBuffer(2097152+9000)),null);
});
test('paste uses the decoded 64 KiB limit; escaped wire text counts separately',()=>{
  assert.equal(typeof wire.serializeIntent,'function','bounded wire serializer is present');
  const text='\u0001'.repeat(65536);
  assert.equal(typeof wire.serializeIntent({kind:'clipboard.paste',text,reqId:'x',tabId:'a',viewportSeq:1},1,1),'string');
  assert.equal(wire.serializeIntent({kind:'clipboard.paste',text:text+'x',reqId:'x',tabId:'a',viewportSeq:1},1,1),null);
  assert.equal(wire.serializeIntent({kind:'text',text},1,1),null);
});
