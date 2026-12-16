import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, stat, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const empty = async () => ({}) as Record<string, any>;
async function mod(name: string): Promise<Record<string, any>> {
  try { return await import('../apps/worker/src/'+name+'.ts'); }
  catch(e) { if ((e as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw e; return empty(); }
}

test('manual address accepts public web schemes only, never a local helper or browser scheme',async()=>{
 const { manualUrl }=await mod('tabs'); assert.equal(typeof manualUrl,'function');
 assert.equal(manualUrl('example.com'),'https://example.com/');
 for(const x of ['file:///tmp/a','chrome://settings','javascript:alert(1)','about:blank','https://u:p@example.com','view-source:https://example.com','http://example.com:9001','//example.com','http://localhost']) assert.throws(()=>manualUrl(x),x);
});

test('profile names are generated, restart prunes only owned private profile prefix',async()=>{
 const { prepareProfiles, newProfile }=await mod('profiles'); assert.equal(typeof prepareProfiles,'function');
 const root=await mkdtemp(path.join(os.tmpdir(),'jb-test-'));
 try { await writeFile(path.join(root,'keep'),'unrelated'); await prepareProfiles(root);
 const a=await newProfile(root); const b=await newProfile(root); assert.notEqual(a,b);
 if(process.platform!=='win32')assert.equal((await stat(a)).mode&0o777,0o700);
 await prepareProfiles(root); assert.deepEqual(await readdir(root),['keep']);
 } finally{await rm(root,{recursive:true,force:true});}
});

test('focus guard rejects stale tab, resize, or generation, coordinates use CSS including last pixel',async()=>{
 const {matchesFocus,cssPoint}=await mod('input');assert.equal(typeof matchesFocus,'function');
 const focus={tabId:'a',viewportSeq:3,generation:1};
 for(const bad of [{tabId:'b'},{viewportSeq:2},{generation:2}])assert.equal(matchesFocus({...focus,...bad},focus),false);
 assert.equal(matchesFocus(focus,focus),true);assert.deepEqual(cssPoint(.25,1,800,600),{x:200,y:599});
 assert.throws(()=>cssPoint(-1,0,800,600));
});

test('disconnect releases held buttons/keys; clipboard keys stay on the gesture path; browser keys reach only the page',async()=>{
 const { ManualInput }=await mod('input');assert.equal(typeof ManualInput,'function');
 const events:any[]=[]; const input=new ManualInput(async (method:string,p:any)=>{events.push([method,p]);});
 await input.handle({kind:'key',key:'Shift',code:'ShiftLeft',action:'down',modifiers:8,repeat:false},800,600);
 await input.handle({kind:'pointer',action:'down',x:.5,y:.2,button:'left',buttons:1,clickCount:1},800,600);
 await input.release(); const n=events.length;assert.ok(events.some(e=>e[1].type==='keyUp'&&e[1].code==='ShiftLeft'));
 assert.ok(events.some(e=>e[1].type==='mouseReleased'&&e[1].button==='left'));
 await input.release();assert.equal(events.length,n);
 for (const [key,code,modifiers] of [['c','KeyC',2],['v','KeyV',4],['x','KeyX',2],['Insert','Insert',8],['Insert','Insert',2],['Delete','Delete',8],['V','KeyV',10],['PrintScreen','PrintScreen',0]] as const)
  await input.handle({kind:'key',key,code,modifiers,action:'down',repeat:false},800,600);
 assert.equal(events.length,n,'clipboard and OS keys are never dispatched to the page');
 // DevTools key events never run browser accelerators, so Chrome's page-level shortcuts reach the page as in Chrome.
 for (const [key,code,modifiers] of [['o','KeyO',2],['F12','F12',0],['l','KeyL',2],['I','KeyI',10],['u','KeyU',2],['b','KeyB',2],['Enter','Enter',2],['ArrowLeft','ArrowLeft',1]] as const)
  await input.handle({kind:'key',key,code,modifiers,action:'down',repeat:false},800,600);
 assert.deepEqual(events.slice(n).map(e=>[e[1].type,e[1].code,e[1].modifiers]),[['rawKeyDown','KeyO',2],['rawKeyDown','F12',0],['rawKeyDown','KeyL',2],['rawKeyDown','KeyI',10],['rawKeyDown','KeyU',2],['rawKeyDown','KeyB',2],['rawKeyDown','Enter',2],['rawKeyDown','ArrowLeft',1]]);
});

test('Enter and Shift+Enter produce native edit keys; IME updates and commit are separate',async()=>{
 const { ManualInput }=await mod('input');assert.equal(typeof ManualInput,'function');
 const events:any[]=[]; const input=new ManualInput(async(method:string,p:any)=>{events.push([method,p]);});
 for(const modifiers of [0,8]){await input.handle({kind:'key',action:'down',key:'Enter',code:'Enter',modifiers,repeat:false},800,600);
 await input.handle({kind:'key',action:'up',key:'Enter',code:'Enter',modifiers,repeat:false},800,600);}
 await input.handle({kind:'composition',text:'Vie',selectionStart:3,selectionEnd:3},800,600);
 await input.handle({kind:'text',text:'Việt'},800,600);
 assert.deepEqual(events.filter(e=>e[1].text==='\r').map(e=>e[1].modifiers),[0,8]);assert.deepEqual(events.slice(-2).map(e=>e[0]),['Input.imeSetComposition','Input.insertText']);
});

test('screencast stores newest under pressure, invalidates resize/tab, rejects oversize and caps frames',async()=>{
 const { LatestFrame }=await mod('screencast');assert.equal(typeof LatestFrame,'function');
 const seen:string[]=[];let writable=false,now=0; const f=new LatestFrame(()=>writable, (v:any)=>{seen.push(v.jpeg);},()=>now);
 const x={generation:1,viewportSeq:1,tabId:'a',width:320,height:240};
 const y={...x,viewportSeq:2}; f.reset(x); f.put(x,'YQ==');f.put(x,'Yg==');
 writable=true;f.flush();assert.deepEqual(seen,['Yg==']);
 f.put(x,'Yw==');f.reset(y);now=200;f.put(x,'ZA==');f.flush();
 assert.deepEqual(seen,['Yg==']);f.put(y,'ZQ==');f.flush();assert.deepEqual(seen,['Yg==','ZQ==']);
 f.put(y,'e'.repeat(3*1024*1024));now=400;f.flush();assert.equal(seen.length,2);
});

test('clipboard request is gesture scoped, bounds UTF-8 and never returns stale content',async()=>{
 const { validateClip, ClipboardBroker }=await mod('clipboard');assert.equal(typeof validateClip,'function');
 assert.doesNotThrow(()=>validateClip('a'.repeat(65536)));assert.throws(()=>validateClip('ệ'.repeat(21846)));
 const events:string[]=[];const broker=new ClipboardBroker(async(op:string,text:string,gesture:()=>Promise<void>)=>{events.push(op);await gesture();return op==='copy'?null:undefined;});
 assert.equal(await broker.copy(async()=>{events.push('gesture');}),null);
 await broker.paste('Việt',async()=>{events.push('gesture');});
 await assert.rejects(()=>broker.paste('x'.repeat(65537),async()=>{}));
 assert.deepEqual(events,['copy','gesture','paste','gesture']);
});

test('worker IPC limits incomplete lines and rejects invalid or stale session envelopes',async()=>{
 const {LineReader,validAttach}=await mod('wire');assert.equal(typeof LineReader,'function');
 const got:any[]=[]; const parser=new LineReader((v:any)=>got.push(v),128);
 parser.push(Buffer.from('{"kind":'));parser.push(Buffer.from('"attach"}\n{"kind":"end"}\n'));assert.deepEqual(got.map(x=>x.kind),['attach','end']);
 assert.throws(()=>parser.push(Buffer.alloc(129,65)));assert.equal(validAttach({kind:'attach',sessionId:'a',generation:1}),true);
 for(const s of [null,{kind:'attach',sessionId:'',generation:2},{kind:'attach',sessionId:'a',generation:-1}]) assert.equal(validAttach(s),false);
});
test('aborting clipboard waits for helper to exit before disposal barrier resolves',async()=>{
 const { ClipboardBroker }=await mod('clipboard');
 let exited=false;const ctl=new AbortController();
 const broker=new ClipboardBroker(async(_op:string,_text:string,_gesture:()=>Promise<void>,signal:AbortSignal)=>new Promise<null>(r=>{
   signal.addEventListener('abort',()=>setTimeout(()=>{exited=true;r(null);},15),{once:true});
 }));
 const transaction=broker.copy(async()=>{},ctl.signal);const rejected=assert.rejects(transaction);ctl.abort();
 await broker.waitForIdle();await rejected;assert.equal(exited,true);
});
test('image paste accepts only bounded PNG and hands the bytes to the native gesture bridge',async()=>{
 const { ClipboardBroker }=await mod('clipboard');
 const calls:any[]=[];const broker=new ClipboardBroker(async(op:string,_text:string,gesture:()=>Promise<void>,_signal:AbortSignal,image?:Buffer)=>{calls.push([op,image?.length]);await gesture();return undefined;});
 const png=Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),Buffer.alloc(32)]);let gestures=0;
 await broker.pasteImage(png,async()=>{gestures++;});
 await assert.rejects(()=>broker.pasteImage(Buffer.from('GIF89a not a png'),async()=>{gestures++;}));
 await assert.rejects(()=>broker.pasteImage(Buffer.concat([png,Buffer.alloc(15*1024*1024)]),async()=>{gestures++;}));
 assert.deepEqual(calls,[['paste-image',png.length]]);assert.equal(gestures,1);
});

test('a drag move carries the held button; pointer and wheel keep their modifiers; zoom maps to CSS pixels',async()=>{
 const {ManualInput}=await mod('input');const events:any[]=[];const input=new ManualInput(async(m:string,p:any)=>{events.push([m,p]);});
 await input.handle({kind:'pointer',action:'down',x:.1,y:.1,button:'left',buttons:1,clickCount:1,modifiers:8},800,600);
 await input.handle({kind:'pointer',action:'move',x:.5,y:.1,button:'none',buttons:1,clickCount:0,modifiers:8},800,600);
 await input.handle({kind:'pointer',action:'move',x:.6,y:.1,button:'none',buttons:0,clickCount:0},800,600);
 await input.handle({kind:'wheel',x:.5,y:.5,deltaX:0,deltaY:100,modifiers:4},640,480,1.25);
 assert.deepEqual(events.map(e=>[e[1].type,e[1].button,e[1].modifiers]),[['mousePressed','left',8],['mouseMoved','left',8],['mouseMoved','none',0],['mouseWheel',undefined,2]]);
 assert.deepEqual([events[3][1].x,events[3][1].y,events[3][1].deltaY],[320,240,80]);
});
test('printable keys reach the page as keystrokes with their character; modified keys never carry text',async()=>{
 const {ManualInput}=await mod('input');const events:any[]=[];const input=new ManualInput(async(m:string,p:any)=>{events.push([m,p]);});
 await input.handle({kind:'key',action:'down',key:' ',code:'Space',modifiers:0,repeat:false,text:' '},800,600);
 await input.handle({kind:'key',action:'up',key:' ',code:'Space',modifiers:0,repeat:false},800,600);
 await input.handle({kind:'key',action:'down',key:'V',code:'KeyV',modifiers:8,repeat:false,text:'V'},800,600);
 await input.handle({kind:'key',action:'down',key:'b',code:'KeyB',modifiers:2,repeat:false,text:'b'},800,600);
 await input.handle({kind:'key',action:'down',key:'ArrowUp',code:'ArrowUp',modifiers:0,repeat:false,text:'x'},800,600);
 assert.deepEqual(events.map(e=>[e[1].type,e[1].code,e[1].text]),[['keyDown','Space',' '],['keyUp','Space',undefined],['keyDown','KeyV','V'],['rawKeyDown','KeyB',undefined],['rawKeyDown','ArrowUp',undefined]]);
 // AZERTY: the key labelled Z sits where QWERTY has W. Chrome's key code follows the label (Ctrl+Z undoes); code stays physical.
 events.length=0;await input.handle({kind:'key',action:'down',key:'z',code:'KeyW',modifiers:2,repeat:false},800,600);
 await input.handle({kind:'key',action:'down',key:'v',code:'Period',modifiers:2,repeat:false},800,600);
 assert.deepEqual(events.map(e=>[e[1].code,e[1].windowsVirtualKeyCode]),[['KeyW',90]],'Dvorak Ctrl+V stays on the clipboard gesture path');
});
test('Chrome browser shortcuts are recognised; ordinary editing keys are not',async()=>{
 const {browserShortcut,shortcutCode}=await mod('input');
 const cases:[string,number,string|null][]=[['KeyF',2,'find'],['F3',0,'find-next'],['F3',8,'find-prev'],['KeyG',10,'find-prev'],['KeyR',2,'reload'],['F5',0,'reload'],['F5',2,'hard-reload'],['KeyR',10,'hard-reload'],
  ['ArrowLeft',1,'back'],['ArrowRight',1,'forward'],['Digit3',2,'tab-3'],['Digit9',2,'tab-last'],['PageDown',2,'tab-next'],['KeyP',2,'print'],['KeyS',2,'save'],['ContextMenu',0,'menu'],['F10',8,'menu'],['Escape',0,'stop'],
  ['KeyF',0,null],['KeyB',2,null],['ArrowLeft',0,null],['KeyA',2,null],['KeyZ',2,null]];
 for(const [code,m,want] of cases)assert.equal(browserShortcut(code,m),want,code+'+'+m);
 // Letters follow the owner's layout (Dvorak Ctrl+P is print, not reload); other scripts keep the physical key.
 assert.equal(browserShortcut(shortcutCode('p','KeyR'),2),'print');assert.equal(browserShortcut(shortcutCode('r','KeyO'),2),'reload');
 assert.equal(shortcutCode('к','KeyR'),'KeyR');assert.equal(shortcutCode('Escape','Escape'),'Escape');
});
test('context menu details from the page world are rebuilt with fixed shapes',async()=>{
 const {cleanMenu}=await mod('page-helper');assert.equal(typeof cleanMenu,'function');
 assert.deepEqual(cleanMenu({x:5,y:6,link:{url:'javascript:alert(1)',text:'x'},image:{url:'https://a.test/i.png'},selection:'s'.repeat(900),editable:{cut:1,copy:true},evil:1}),
  {x:5,y:6,image:{url:'https://a.test/i.png'},selection:'s'.repeat(512),editable:{cut:false,copy:true,paste:false,selectAll:false,undo:false,redo:false}});
 assert.equal(cleanMenu(null),null);
});
test('zoom helper: one request at a time, bounded arguments, restarts after it stops',async()=>{
 const {X11Zoom}=await mod('x11-input');const {spawn}=await import('node:child_process');
 const script="process.stdout.write('ready\\n');require('readline').createInterface({input:process.stdin}).on('line',l=>process.stdout.write((/^(in|out|reset|escape) \\d+ \\d+$/.test(l)?'ok':'error')+'\\n'))";
 let spawned=0;const zoom=new X11Zoom(()=>{spawned++;return spawn(process.execPath,['-e',script],{stdio:['pipe','pipe','ignore']});});
 assert.deepEqual(await Promise.all([zoom.zoom('in',11,11),zoom.zoom('reset',0,0),zoom.escape()]),[true,true,true]);
 assert.equal(await zoom.zoom('in',-1,5),false);assert.equal(await zoom.zoom('evil' as never,1,1),false);
 assert.equal(spawned,1);zoom.close();
 assert.equal(await zoom.zoom('out',1,1),true);assert.equal(spawned,2);zoom.close();
 // A helper that never reports ready is killed, so a zoom request cannot stall the session's command queue.
 const stuck=new X11Zoom(()=>spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['pipe','pipe','ignore']}));
 const started=Date.now();assert.equal(await stuck.zoom('in',1,1),false);assert.ok(Date.now()-started<6000);stuck.close();
});