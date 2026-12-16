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
test('pointer motion above the soft budget is shed without ending the owner channel',async t=>{
 const {worker,open}=await setup(t);const {control,generation}=await open();
 let closed=false;control.on('close',()=>{closed=true;});
 worker.handler({kind:'state',generation,activeTabId:'tab-a',viewportSeq:3});await delay(20);
 for(let seq=1;seq<=400;seq++)control.send(JSON.stringify({kind:'pointer',action:'move',x:.5,y:.5,button:'none',buttons:0,clickCount:0,generation,seq,tabId:'tab-a',viewportSeq:3}));
 control.send(JSON.stringify({kind:'key',action:'down',key:'a',code:'KeyA',modifiers:0,repeat:false,generation,seq:401,tabId:'tab-a',viewportSeq:3}));
 for(let i=0;i<50&&!worker.sent.some(m=>m.kind==='key');i++)await delay(10);
 const moves=worker.sent.filter(m=>m.kind==='pointer').length;
 assert.equal(closed,false);assert.ok(moves>0&&moves<400,'motion was shed, not forwarded in full: '+moves);
 assert.ok(worker.sent.some(m=>m.kind==='key'),'non-motion input still reaches the worker');
});
test('image paste uploads in chunks, reaches the worker once, and worker replies reach the owner',async t=>{
 const {worker,open}=await setup(t);const {control,generation}=await open();
 const messages:WorkerMessage[]=[];control.on('message',raw=>messages.push(JSON.parse(String(raw))));
 worker.handler({kind:'state',generation,activeTabId:'tab-a',viewportSeq:3});await delay(20);
 const png=Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),Buffer.alloc(150_000,7)]);
 const total=Math.ceil(png.length/65536);
 for(let index=0;index<total;index++){
  const head=Buffer.from(JSON.stringify({uploadId:'up-1',index,total,size:png.length}));const n=Buffer.alloc(4);n.writeUInt32BE(head.length);
  control.send(Buffer.concat([n,head,png.subarray(index*65536,(index+1)*65536)]));
 }
 control.send(JSON.stringify({kind:'clipboard.image',generation,seq:1,tabId:'tab-a',viewportSeq:3,reqId:'img-1',uploadId:'up-1'}));
 control.send(JSON.stringify({kind:'clipboard.image',generation,seq:2,tabId:'tab-a',viewportSeq:3,reqId:'img-2',uploadId:'up-1'}));
 for(let i=0;i<50&&!messages.some(m=>m.kind==='error');i++)await delay(10);
 const pasted=worker.sent.filter(m=>m.kind==='clipboard.image');
 assert.equal(pasted.length,1,'an upload is consumed by exactly one paste');
 assert.equal(pasted[0].png,png.toString('base64'));assert.equal(pasted[0].uploadId,undefined);
 worker.handler({kind:'ack',generation,seq:1});worker.handler({kind:'notice',generation,message:'Tab đã được mở lại.'});await delay(30);
 assert.deepEqual(messages.filter(m=>m.kind==='ack').map(m=>m.seq),[1],'the paste is acknowledged like any other input');
 assert.deepEqual(messages.filter(m=>m.kind==='notice').map(m=>m.message),['Tab đã được mở lại.']);
});

test('frames wait for the owner acknowledgements; only the newest frame is kept meanwhile',async t=>{
 const {worker,open}=await setup(t);const {frames,generation}=await open();
 const got:number[]=[];frames.on('message',raw=>{const b=Buffer.from(raw as Buffer);got.push(JSON.parse(b.subarray(4,4+b.readUInt32BE(0)).toString()).frameSeq);});
 worker.handler({kind:'state',generation,activeTabId:'tab-a',viewportSeq:3});await delay(20);
 const jpeg=Buffer.from([0xff,0xd8,0xff,0xd9]).toString('base64');
 for(let frameSeq=1;frameSeq<=5;frameSeq++){worker.handler({kind:'frame',generation,tabId:'tab-a',viewportSeq:3,frameSeq,width:800,height:600,jpeg});await delay(15);}
 await delay(100);assert.deepEqual(got,[1,2],'at most two frames travel unacknowledged');
 frames.send('2');await delay(80);assert.deepEqual(got,[1,2,5],'after the acknowledgement only the newest frame follows');
 const closed=once(frames,'close');frames.send('not a frame number');assert.equal((await closed)[0],1008);
});
test('browser UI notices reach the owner only for the active tab and current view, and cut results are bound',async t=>{
 const {worker,open}=await setup(t);const {control,generation}=await open();
 const messages:WorkerMessage[]=[];control.on('message',raw=>messages.push(JSON.parse(String(raw))));
 worker.handler({kind:'state',generation,activeTabId:'tab-a',viewportSeq:3});await delay(20);
 worker.handler({kind:'cursor',generation,tabId:'tab-a',cursor:'text'});
 worker.handler({kind:'cursor',generation,tabId:'tab-b',cursor:'pointer'});
 worker.handler({kind:'contextMenu',generation,tabId:'tab-a',viewportSeq:2,x:.1,y:.1});
 worker.handler({kind:'contextMenu',generation,tabId:'tab-a',viewportSeq:3,x:.2,y:.2,selection:'Việt'});
 worker.handler({kind:'findResult',generation,tabId:'tab-a',query:'x'.repeat(9000),matches:1,active:1});
 worker.handler({kind:'shortcut',generation,tabId:'tab-a',command:'find',taken:false});
 control.send(JSON.stringify({kind:'clipboard.cut',generation,seq:1,tabId:'tab-a',viewportSeq:3,reqId:'cut-1'}));
 for(let i=0;i<20&&!worker.sent.some(m=>m.kind==='clipboard.cut');i++)await delay(10);
 worker.handler({kind:'clipboardResult',generation,reqId:'cut-1',text:'đã cắt'});
 await delay(40);
 assert.deepEqual(messages.filter(m=>m.kind!=='state').map(m=>[m.kind,m.cursor??m.selection??m.command??m.text]),
  [['cursor','text'],['contextMenu','Việt'],['shortcut','find'],['clipboardResult','đã cắt']]);
});