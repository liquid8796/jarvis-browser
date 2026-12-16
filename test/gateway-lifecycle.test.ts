import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import WebSocket from 'ws';
import {makeGateway} from '../apps/gateway/src/app.js';
import {hashPassword} from '../apps/gateway/src/auth.js';
import type {WorkerMessage,WorkerTransport} from '../apps/gateway/src/worker-client.js';
const origin='https://jarvis.example.test';
class WorkerHarness implements WorkerTransport{
 handler:(msg:WorkerMessage)=>void=()=>{};
 lost=()=>{}; sent:WorkerMessage[]=[]; resets=0; blockEnd=false;
 onMessage(fn:(msg:WorkerMessage)=>void){this.handler=fn;}
 onLost(fn:()=>void){this.lost=fn;}
 send(msg:WorkerMessage){this.sent.push(msg);return !(this.blockEnd && msg.kind==='end');}
 reset(){this.resets++;this.lost();}
 close(){}
}
async function setup(t:{after:(fn:()=>Promise<void>)=>void}){
 const worker=new WorkerHarness();
 const gw=await makeGateway({origin,ownerHash:await hashPassword('fixed-test-long-password'),worker,disableAssets:true});
 t.after(()=>gw.close());const base=(await gw.listen({host:'127.0.0.1',port:0})).replace(/^http/,'ws');
 const login=await gw.inject({method:'POST',url:'/api/login',headers:{origin},payload:{password:'fixed-test-long-password'}});
 const cookie=String(login.headers['set-cookie']).split(';')[0], headers={Origin:origin,Cookie:cookie};
 async function open(){
  const control=new WebSocket(base+'/ws/control',{headers});
  const [raw]=await once(control,'message');const hello=JSON.parse(String(raw));assert.equal(hello.kind,'hello');
  const frames=new WebSocket(base+'/ws/frames?generation='+hello.generation,{headers});await once(frames,'open');
  return {control,frames,generation:hello.generation as number};
 }
 return {worker,gw,cookie,open,openFrames:(generation:number)=>new WebSocket(base+'/ws/frames?generation='+generation,{headers})};
}
test('worker transport loss invalidates both channels and input generation',async t=>{
 const {worker,open}=await setup(t);const first=await open();
 const lost=Promise.all([once(first.control,'close'),once(first.frames,'close')]);worker.lost();
 const closed=await Promise.race([lost,delay(750,null)]);
 assert.ok(closed,'both channels should close on worker loss');assert.deepEqual(closed.map(c=>c[0]),[1012,1012]);
 const next=await open();assert.ok(next.generation>first.generation);
 next.control.send(JSON.stringify({kind:'tab.new',generation:first.generation,seq:1}));
 await delay(40);assert.equal(worker.sent.filter(m=>m.kind==='tab.new').length,0);
});
test('failed terminal cleanup forces the worker transport to reset',async t=>{
 const {worker,gw,cookie,open}=await setup(t);await open();worker.blockEnd=true;
 const logout=await gw.inject({method:'POST',url:'/api/logout',headers:{origin,cookie}});
 assert.equal(logout.statusCode,204);assert.equal(worker.resets,1);
});
test('only a bound one-time clipboard result reaches the owner',async t=>{
 const {worker,open}=await setup(t);const {control,generation}=await open();
 const messages:WorkerMessage[]=[];control.on('message',raw=>messages.push(JSON.parse(String(raw))));
 worker.handler({kind:'state',generation,activeTabId:'tab-a',viewportSeq:3});
 worker.handler({kind:'clipboardResult',generation,reqId:'unsolicited',text:'never send'});
 control.send(JSON.stringify({kind:'clipboard.copy',generation,seq:1,tabId:'tab-a',viewportSeq:3,reqId:'accepted'}));
 for(let i=0;i<20&&!worker.sent.some(m=>m.kind==='clipboard.copy');i++)await delay(10);
 assert.ok(worker.sent.some(m=>m.kind==='clipboard.copy'));
 worker.handler({kind:'clipboardResult',generation,reqId:'accepted',text:'Tiếng Việt'});
 worker.handler({kind:'clipboardResult',generation,reqId:'accepted',text:'do not repeat'});
 await delay(30);
 assert.deepEqual(messages.filter(m=>m.kind==='clipboardResult').map(m=>m.text),['Tiếng Việt']);
});

test('same-generation frame reconnect restores only the latest matching static tab frame',async t=>{
 const {worker,open,openFrames}=await setup(t);
 const {control,frames,generation}=await open();
 const makeFrame=(frameSeq:number,viewportSeq:number)=>({kind:'frame',generation,tabId:'tab-a',viewportSeq,frameSeq,width:800,height:600,jpeg:Buffer.from([255,216,255,217]).toString('base64')});
 const seqFrom=(raw:Buffer)=>JSON.parse(raw.subarray(4,4+raw.readUInt32BE(0)).toString()).frameSeq;
 worker.handler({kind:'state',generation,activeTabId:'tab-a',viewportSeq:3});
 const original=once(frames,'message');
 worker.handler(makeFrame(1,3));
 assert.equal(seqFrom((await original)[0]),1);
 const gone=once(frames,'close');
 frames.terminate();
 await gone;
 const replacement=openFrames(generation);
 const replay=await Promise.race([once(replacement,'message'),delay(650,null)]);
 assert.ok(replay,'reopened frame channel should show a static page without waiting for new rendering');
 assert.equal(seqFrom(replay[0]),1);
 assert.equal(control.readyState,WebSocket.OPEN);
 assert.equal(worker.sent.filter(m=>m.kind==='attach').length,1);
 worker.handler({kind:'state',generation,activeTabId:'tab-a',viewportSeq:4});
 const third=openFrames(generation);
 const message=once(third,'message');
 await once(third,'open');
 worker.handler(makeFrame(2,4));
 assert.equal(seqFrom((await message)[0]),2,'reopening a changed viewport never replays its old frame');
});
