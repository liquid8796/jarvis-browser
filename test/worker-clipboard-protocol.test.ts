import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type {BrowserContext} from 'playwright';

test('paste helper owns selection until the guarded gesture finishes, then acknowledges cleanup',{timeout:4500},async t=>{
 const worker=await import('../apps/worker/src/clipboard.js');
 const run=(worker as unknown as Record<string,Function>).runClipboardHelper;
 assert.equal(typeof run,'function');
 // Synthetic bounded stdio helper, with no real clipboard, account, or website access.
 const p=spawn(process.execPath,['-e',`
 const rl=require('node:readline').createInterface({input:process.stdin});let ready=false;
 rl.on('line',line=>{
  if(!ready){if(Buffer.from(line,'base64').toString('utf8')!=='Xin chào')process.exit(2);
   ready=true;process.stdout.write('ready\\n');return;}
  if(line!=='gesture-done')process.exit(3);
  rl.close();process.stdout.write('done\\n',()=>process.exit(0));
 });
 `],{stdio:['pipe','pipe','ignore']});
 t.after(()=>{if(p.exitCode===null)p.kill();});
 let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});let started!:()=>void;const ready=new Promise<void>(r=>{started=r;});
 let complete=false;
 const transaction=run(p,'paste','Xin chào',async()=>{started();await gate;}).then(()=>{complete=true;});
 // Avoid an unhandled rejection even if the protocol under regression fails early.
 void transaction.catch(()=>{});
 await ready;await new Promise(r=>setTimeout(r,25));assert.equal(complete,false);assert.equal(p.exitCode,null);
 release();await transaction;assert.equal(complete,true);assert.equal(p.exitCode,0);
});

test('paste rejects a helper that reports success before the native gesture has finished',{timeout:4500},async t=>{
 const worker=await import('../apps/worker/src/clipboard.js');
 const run=(worker as unknown as Record<string,Function>).runClipboardHelper;assert.equal(typeof run,'function');
 const p=spawn(process.execPath,['-e',`process.stdin.once('data',()=>process.stdout.write('ready\\ndone\\n',()=>process.exit(0)));`],{stdio:['pipe','pipe','ignore']});
 t.after(()=>{if(p.exitCode===null)p.kill();});
 let done!:()=>void;const gate=new Promise<void>(r=>{done=r;});
 try{await assert.rejects(run(p,'paste','test',()=>gate));}finally{done();}
});

test('image paste helper receives the PNG bytes and follows the same gesture handshake',{timeout:4500},async t=>{
 const worker=await import('../apps/worker/src/clipboard.js');
 const run=(worker as unknown as Record<string,Function>).runClipboardHelper;
 const png=Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),Buffer.alloc(200_000,3)]);
 // Synthetic helper: checks the decoded size and signature, then requires gesture-done.
 const p=spawn(process.execPath,['-e',`
 const rl=require('node:readline').createInterface({input:process.stdin});let ready=false;
 rl.on('line',line=>{
  if(!ready){const b=Buffer.from(line,'base64');if(b.length!==${png.length}||b[0]!==0x89||b[1]!==0x50)process.exit(2);
   ready=true;process.stdout.write('ready\\n');return;}
  if(line!=='gesture-done')process.exit(3);
  rl.close();process.stdout.write('done\\n',()=>process.exit(0));
 });
 `],{stdio:['pipe','pipe','ignore']});
 t.after(()=>{if(p.exitCode===null)p.kill();});
 let gestures=0;
 await run(p,'paste-image','',async()=>{gestures++;},undefined,{payload:png,timeoutMs:4000});
 assert.equal(gestures,1);assert.equal(p.exitCode,0);
});

test('failed native paste never dispatches a late V key after a stalled Control ACK',{timeout:4500},async t=>{
 const {BrowserSession}=await import('../apps/worker/src/chromium.js');
 const {ClipboardBroker}=await import('../apps/worker/src/clipboard.js');
 const keys:string[]=[];
 let controlSent!:()=>void;const controlStarted=new Promise<void>(r=>{controlSent=r;});
 let ackControl!:()=>void;const controlAck=new Promise<void>(r=>{ackControl=r;});
 const page=Object.assign(new EventEmitter(),{
  url:()=>'about:blank',isClosed:()=>false,title:async()=>'',
  setViewportSize:async()=>{},bringToFront:async()=>{},
  keyboard:{down:async(key:string)=>{keys.push(key);if(key==='Control'){controlSent();await controlAck;}},up:async()=>{}}
 });
 const ctx=Object.assign(new EventEmitter(),{
  pages:()=>[page],close:async()=>{},
  newCDPSession:async()=>Object.assign(new EventEmitter(),{detach:async()=>{},send:async(method:string)=>{
   if(method==='Page.getNavigationHistory')return {currentIndex:0,entries:[{}]};
   if(method==='Page.captureScreenshot')return {data:'eA=='};
  }})
 });
 let state:{generation:number;activeTabId:string;viewportSeq:number}|undefined;
 const base=await mkdtemp(path.join(os.tmpdir(),'jb-stale-paste-'));
 const session=new BrowserSession(ctx as unknown as BrowserContext,base,m=>{if(m.kind==='state')state=m as typeof state;},()=>false);
 t.after(async()=>{ackControl();await session.close();});
 let late:Promise<void>|undefined;let scope:AbortSignal|undefined;
 Object.assign(session,{clip:new ClipboardBroker(async(_op,_text,gesture,signal)=>{
  scope=signal;late=gesture();void late.catch(()=>{});
  await controlStarted;throw Error('synthetic clipboard deadline');
 })});
 await session.attach(1);
 await assert.rejects(()=>session.command({kind:'clipboard.paste',text:'fixture only',reqId:'late-paste',
  generation:1,tabId:state!.activeTabId,viewportSeq:state!.viewportSeq}),/synthetic clipboard deadline/);
 ackControl();await late?.catch(()=>{});
 assert.deepEqual(keys,['Control'],'late Chrome ACK must not dispatch the clipboard key');
 assert.equal(scope?.aborted,true,'failed gesture scope is invalidated');
});

test('a crashed renderer is replaced by a reopened tab instead of being lost',{timeout:4500},async t=>{
 const {BrowserSession}=await import('../apps/worker/src/chromium.js');
 type FakePage=EventEmitter&{current:string;closed:boolean;gotos:string[];url():string;isClosed():boolean};
 const pages:FakePage[]=[];
 const makePage=(url:string)=>{const page:FakePage=Object.assign(new EventEmitter(),{current:url,closed:false,gotos:[] as string[],
  url(){return page.current;},isClosed(){return page.closed;},title:async()=>'',setViewportSize:async()=>{},bringToFront:async()=>{},
  close:async()=>{if(!page.closed){page.closed=true;page.emit('close');}},
  goto:async(u:string)=>{page.gotos.push(u);page.current=u;return null;},keyboard:{down:async()=>{},up:async()=>{}}});
  pages.push(page);return page;};
 const first=makePage('https://chat.example.test/c/1');
 const ctx:EventEmitter=Object.assign(new EventEmitter(),{
  pages:()=>[first],close:async()=>{},
  newPage:async()=>{const p=makePage('about:blank');ctx.emit('page',p);return p;},
  newCDPSession:async()=>Object.assign(new EventEmitter(),{detach:async()=>{},send:async(method:string)=>{
   if(method==='Page.getNavigationHistory')return {currentIndex:0,entries:[{}]};
   if(method==='Page.captureScreenshot')return {data:'eA=='};
  }})
 });
 const seen:Record<string,any>[]=[];
 const base=await mkdtemp(path.join(os.tmpdir(),'jb-crash-'));
 const session=new BrowserSession(ctx as unknown as BrowserContext,base,m=>seen.push(m),()=>false);
 t.after(()=>session.close());
 await session.attach(1);
 const before=seen.filter(m=>m.kind==='state').at(-1)!.activeTabId;
 first.emit('crash');
 for(let i=0;i<100&&!pages[1]?.gotos.length;i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(first.closed,true,'crashed target is released');
 assert.deepEqual(pages[1].gotos,['https://chat.example.test/c/1'],'the same page is reopened in the replacement tab');
 const state=seen.filter(m=>m.kind==='state').at(-1)!;
 assert.equal(state.tabs.length,1);assert.notEqual(state.activeTabId,before);
 assert.ok(seen.some(m=>m.kind==='notice'),'the owner is told why the tab reloaded');
});