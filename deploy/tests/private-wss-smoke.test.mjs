import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, mkdir, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';

test('private TLS and WSS smoke observes a frame from actual Chromium', {timeout:45000}, async()=>{
 const ssl=process.env.JB_SMOKE_FIXTURE_OPENSSL||'openssl';
 const exe=[process.env.JB_TEST_CHROMIUM_PATH,chromium.executablePath(),join(process.env.ProgramFiles||'C:/Program Files','Google/Chrome/Application/chrome.exe')].find(f=>f&&existsSync(f));
 assert.ok(exe,'existing Chromium required');
 const {exercise,ORIGIN}=await import('./private-wss-smoke.mjs');
 const {makeGateway}=await import('../../apps/gateway/src/app.ts');
 const {hashPassword}=await import('../../apps/gateway/src/auth.ts');
 const {WorkerOwner}=await import('../../apps/worker/src/owner.ts');
 const {launchSession}=await import('../../apps/worker/src/chromium.ts');
 const d=await mkdtemp(join(tmpdir(),'jb-wss-owned-'));
 const unused=createServer((_q,r)=>{r.writeHead(403);r.end();});
 unused.on('connect',(_q,s)=>s.destroy());
 let gw, owner;
 const peer={};let output=()=>{};
 try{
  const crt=join(d,'tls-cert.pem'), key=join(d,'tls-key.pem'), profiles=join(d,'profiles');
  const host=new URL(ORIGIN).hostname;
  assert.equal(spawnSync(ssl,['req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN='+host,'-addext','subjectAltName=DNS:'+host,'-keyout',key,'-out',crt],{stdio:'ignore'}).status,0);
  await mkdir(profiles);
  unused.listen(0,'127.0.0.1');await once(unused,'listening');
  const password=randomBytes(24).toString('hex');
  owner=new WorkerOwner(()=>launchSession({profileRoot:profiles,proxy:'http://127.0.0.1:'+unused.address().port,executablePath:exe,headless:true},p=>output(p),()=>true),p=>output(p));
  await owner.open(peer);
  gw=await makeGateway({origin:ORIGIN,ownerHash:await hashPassword(password),disableAssets:true,worker:{
   send(p){void owner.receive(peer,p).catch(()=>output({kind:'error',generation:p.generation}));return true;},
   onMessage(fn){output=fn;},close(){},isConnected(){return true;}
  }});
  await gw.listen({host:'127.0.0.1',port:0});
  const phases=[];
  await exercise({cert:await readFile(crt),key:await readFile(key),password,upstreamPort:gw.server.address().port,
    holdSeconds:0,ready:()=>phases.push('ready')});
  assert.deepEqual(phases,['ready']);
 }finally{
  if(gw)await gw.close();
  if(owner)await owner.lost(peer);
  if(unused.listening){unused.closeAllConnections();await new Promise(r=>unused.close(r));}
  await rm(d,{recursive:true,force:true});
 }
});
