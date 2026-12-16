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
