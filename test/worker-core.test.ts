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

test('disconnect releases held buttons/keys, disallows browser chrome and native file/clipboard shortcuts',async()=>{
 const { ManualInput }=await mod('input');assert.equal(typeof ManualInput,'function');
 const events:any[]=[]; const input=new ManualInput(async (method:string,p:any)=>{events.push([method,p]);});
 await input.handle({kind:'key',key:'Shift',code:'ShiftLeft',action:'down',modifiers:8,repeat:false},800,600);
 await input.handle({kind:'pointer',action:'down',x:.5,y:.2,button:'left',buttons:1,clickCount:1},800,600);
 await input.release(); const n=events.length;assert.ok(events.some(e=>e[1].type==='keyUp'&&e[1].code==='ShiftLeft'));
 assert.ok(events.some(e=>e[1].type==='mouseReleased'&&e[1].button==='left'));
 await input.release();assert.equal(events.length,n);
 for (const [key,code,modifiers] of [['o','KeyO',2],['v','KeyV',4],['F12','F12',0],['Insert','Insert',8],['l','KeyL',2],['I','KeyI',10],['u','KeyU',2],['Delete','Delete',10]] as const)
  await input.handle({kind:'key',key,code,modifiers,action:'down',repeat:false},800,600);
 assert.equal(events.length,n);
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
