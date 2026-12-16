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
test('image paste uses a pasted image file, and its upload chunks decode on the gateway',async()=>{
  assert.equal(typeof clip.clipboardImage,'function','clipboard image picker is present');
  const file={name:'screenshot.png',type:'image/png'};
  const items=[{kind:'string',type:'text/html',getAsFile:()=>null},{kind:'file',type:'image/png',getAsFile:()=>file}];
  assert.equal(clip.clipboardImage({items,files:[]}),file);
  assert.equal(clip.clipboardImage({items:[{kind:'file',type:'application/pdf',getAsFile:()=>({})}],files:[]}),null);
  const {decodeUploadChunk}=await import('../packages/protocol/src/index.js');
  const out=wire.encodeUploadChunk({uploadId:'u-1',index:0,total:1,size:3},new Uint8Array([1,2,3]));
  const decoded=decodeUploadChunk(Buffer.from(out));
  assert.deepEqual(decoded.header,{uploadId:'u-1',index:0,total:1,size:3});assert.deepEqual([...decoded.bytes],[1,2,3]);
});
test('a printable keystroke reaches the page as that key with its character; IME, dead keys and injected letters stay text',()=>{
  assert.equal(typeof keyboard.InputBridge,'function','input bridge is present');
  const out:any[]=[];const kb=new keyboard.InputBridge((x:unknown)=>out.push(x));kb.setFocused(true);
  assert.equal(kb.key(key(' ',{code:'Space'}),'down'),false);kb.input(' ','insertText');assert.equal(kb.key(key(' ',{code:'Space'}),'up'),true);
  kb.key(key('e'),'down');kb.input('e','insertText');kb.key(key('e'),'up');
  // UniKey-style correction: Backspace, then an injected precomposed letter without a physical key code.
  kb.key(key('Backspace',{code:'Backspace'}),'down');kb.key(key('Backspace',{code:'Backspace'}),'up');
  kb.key(key('ê',{code:''}),'down');kb.input('ê','insertText');
  kb.key(key('e'),'down');kb.input('é','insertText');
  assert.deepEqual(out.map(x=>[x.kind,x.action??'',x.code??'',x.text??'']),[
   ['key','down','Space',' '],['key','up','Space',''],['key','down','KeyE','e'],['key','up','KeyE',''],
   ['key','down','Backspace',''],['key','up','Backspace',''],['text','','','ê'],['text','','','é']]);
});
test('Chrome shortcuts: browser-level ones stay in the owner UI, page-level ones reach the page',()=>{
  assert.equal(typeof keyboard.localShortcut,'function','shortcut table is present');
  const k=(code:string,props:Record<string,unknown>={})=>({key:'',code,ctrlKey:false,altKey:false,metaKey:false,shiftKey:false,isComposing:false,repeat:false,...props});
  const L=keyboard.localShortcut,U=keyboard.uiShortcut;
  const local:[ReturnType<typeof k>,string][]=[[k('KeyL',{ctrlKey:true}),'address'],[k('KeyD',{altKey:true}),'address'],[k('F6'),'address'],[k('KeyT',{ctrlKey:true}),'tab.new'],
   [k('KeyT',{ctrlKey:true,shiftKey:true}),'tab.reopen'],[k('KeyW',{ctrlKey:true}),'tab.close'],[k('Tab',{ctrlKey:true,shiftKey:true}),'tab.prev'],[k('Equal',{ctrlKey:true,shiftKey:true}),'zoom.in'],
   [k('Minus',{ctrlKey:true}),'zoom.out'],[k('Digit0',{metaKey:true}),'zoom.reset'],[k('KeyC',{ctrlKey:true}),'copy'],[k('KeyX',{ctrlKey:true}),'cut'],[k('Delete',{shiftKey:true}),'cut'],
   [k('KeyV',{ctrlKey:true,shiftKey:true}),'paste-plain'],[k('F11'),'browser']];
  for(const [e,want] of local)assert.equal(L(e),want,e.code);
  for(const e of [k('KeyF',{ctrlKey:true}),k('KeyB',{ctrlKey:true}),k('KeyR',{ctrlKey:true}),k('ArrowLeft',{altKey:true}),k('KeyZ',{ctrlKey:true}),k('Enter',{ctrlKey:true}),k('F5')])assert.equal(L(e),null,e.code);
  assert.equal(U(k('F5')),'reload');assert.equal(U(k('ArrowLeft',{altKey:true})),'back');assert.equal(U(k('KeyF',{ctrlKey:true})),'find');assert.equal(U(k('KeyP',{ctrlKey:true})),'print');
  assert.equal(U(k('KeyC',{ctrlKey:true})),null,'copy inside Jarvis inputs stays native');assert.equal(U(k('KeyL',{ctrlKey:true})),'address');
  // Letters follow the layout, as in Chrome: AZERTY Ctrl+Z (physical W) is undo for the page, Ctrl+W (physical Z) closes the tab.
  assert.equal(L(k('KeyW',{key:'z',ctrlKey:true})),null);assert.equal(L(k('KeyZ',{key:'w',ctrlKey:true})),'tab.close');
  assert.equal(L(k('BracketRight',{key:'+',ctrlKey:true})),'zoom.in','German + key');assert.equal(L(k('KeyT',{key:'е',ctrlKey:true})),'tab.new','Cyrillic layout keeps the physical key');
  assert.equal(U(k('KeyR',{key:'p',ctrlKey:true})),'print','Dvorak Ctrl+P');
});
test('worker UI events are rebuilt with fixed shapes before reaching the interface',()=>{
  assert.equal(typeof wire.pageEvent,'function','page event parser is present');
  assert.deepEqual(wire.pageEvent({kind:'contextMenu',tabId:'a',viewportSeq:2,x:.5,y:.25,link:{url:'javascript:alert(1)'},image:{url:'https://x.test/a.png'},editable:{cut:true,undo:'yes'},extra:1}),
   {kind:'contextMenu',tabId:'a',viewportSeq:2,menu:{x:.5,y:.25,image:{url:'https://x.test/a.png'},editable:{cut:true,copy:false,paste:false,selectAll:false,undo:false,redo:false}}});
  assert.equal(wire.pageEvent({kind:'cursor',tabId:'a',cursor:'url(x)'}),null);
  assert.deepEqual(wire.pageEvent({kind:'hover',tabId:'a',url:'data:text/html,x'}),{kind:'hover',tabId:'a',url:''});
  assert.equal(wire.pageEvent({kind:'findResult',tabId:'a',query:'q',matches:5000,active:1}),null);
});