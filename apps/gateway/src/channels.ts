import type {IncomingMessage,Server} from 'node:http';
import type {Duplex} from 'node:stream';
import WebSocket,{WebSocketServer} from 'ws';
import {encodeFrame,FRAME_LIMIT,INPUT_LIMIT,parseControl,WIRE_LIMIT,type FrameHeader} from '../../../packages/protocol/src/index.js';
import type {Owner,OwnerSessions} from './auth.js';
import type {WorkerMessage,WorkerTransport} from './worker-client.js';

interface Controller{
 owner:Owner;control:WebSocket;frames?:WebSocket;generation:number;seq:number;
 viewportSeq:number;activeTabId:string|null;pending?:Buffer;latest?:Buffer;windowStart:number;messages:number;wireBytes:number;
 copy?:{reqId:string;seq:number;tabId:string;viewportSeq:number;expiresAt:number};
}
type AliveSocket=WebSocket & {alive?:boolean};
const CLOSED={replaced:4409,revoked:4401,policy:1008,network:1012};
const end=(ws:WebSocket|undefined,code:number)=>{if(ws?.readyState===WebSocket.OPEN)ws.close(code);};
const safeSend=(ws:WebSocket|undefined,data:Buffer|string)=>{
 if(!ws || ws.readyState!==WebSocket.OPEN)return;
 ws.send(data,{binary:Buffer.isBuffer(data)},error=>{if(error)ws.terminate();});
};
const refuse=(socket:Duplex,code:401|403|404|409)=>{
 const labels={401:'Unauthorized',403:'Forbidden',404:'Not Found',409:'Conflict'};
 socket.end('HTTP/1.1 '+code+' '+labels[code]+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
};
export function mountChannels(server:Server,origin:string,owners:OwnerSessions,worker:WorkerTransport){
 const controlServer=new WebSocketServer({noServer:true,maxPayload:WIRE_LIMIT,perMessageDeflate:false});
 const frameServer=new WebSocketServer({noServer:true,maxPayload:1024,perMessageDeflate:false});
 let current:Controller|null=null, generation=0, lastSessionId:string|null=null;
 let ending:{sessionId:string;generation:number;timer:ReturnType<typeof setTimeout>}|null=null;
 const json=(c:Controller,message:WorkerMessage)=>{
  if(c.control.bufferedAmount>256*1024){stop(c,CLOSED.network);return;}
  safeSend(c.control,JSON.stringify(message));
 };
 function stop(c:Controller,code:number,detach=true){
  if(current===c){
   current=null;
   if(detach&&lastSessionId===c.owner.id&&!worker.send({kind:'detach',generation:c.generation,sessionId:c.owner.id}))worker.reset?.();
  }
  c.pending=c.latest=undefined;c.copy=undefined;
  end(c.control,code);end(c.frames,code);
 }
 function attach(c:Controller){
  if(current!==c||ending)return;
  if(worker.send({kind:'attach',sessionId:c.owner.id,generation:c.generation})){
   lastSessionId=c.owner.id;
  }else{
   json(c,{kind:'error',generation:c.generation,message:'Trình duyệt OCI chưa sẵn sàng.'});
  }
 }
 worker.onReady?.(()=>{if(current)attach(current);});
 worker.onLost?.(()=>{
  if(ending){clearTimeout(ending.timer);ending=null;}lastSessionId=null;
  if(current)stop(current,CLOSED.network,false);
 });
 function prepare(ws:AliveSocket){
  ws.alive=true;ws.on('pong',()=>{ws.alive=true;});ws.on('error',()=>{ws.terminate();});
 }
 function start(ws:WebSocket,owner:Owner){
  if(current)stop(current,CLOSED.replaced);
  const c:Controller={owner,control:ws,generation:++generation,seq:0,viewportSeq:0,activeTabId:null,windowStart:Date.now(),messages:0,wireBytes:0};
  current=c; owners.touch(owner); prepare(ws);
  ws.on('close',()=>{if(current===c)stop(c,CLOSED.network);});
  ws.on('message',(data,binary)=>{
   if(current!==c || owners.current()!==owner)return;
   const now=Date.now();if(now-c.windowStart>=1000){c.windowStart=now;c.messages=0;c.wireBytes=0;}
   if(++c.messages>240){stop(c,CLOSED.policy);return;}
   try{
    if(binary || Array.isArray(data))throw new Error('invalid input');
    c.wireBytes+=data.byteLength;
    if(c.wireBytes>1024*1024)throw new Error('rate limit');
    const msg=parseControl(Buffer.isBuffer(data)?data.toString('utf8'):Buffer.from(data).toString('utf8'));
    if(msg.generation!==c.generation || msg.seq<=c.seq)return;
    c.seq=msg.seq;
    if('viewportSeq' in msg && (msg.viewportSeq!==c.viewportSeq||msg.tabId!==c.activeTabId))return;
    owners.touch(owner);
    if(['viewport','navigate','back','forward','reload','tab.activate','tab.new','tab.close'].includes(msg.kind))c.copy=undefined;
    if(msg.kind==='clipboard.copy')c.copy={reqId:msg.reqId,seq:msg.seq,tabId:msg.tabId,viewportSeq:msg.viewportSeq,expiresAt:now+2500};
    if(!worker.send(msg)){
     if(lastSessionId===c.owner.id){stop(c,CLOSED.network,false);worker.reset?.();}
     else json(c,{kind:'error',generation:c.generation,seq:msg.seq,message:'Trình duyệt OCI chưa sẵn sàng.'});
    }
   }catch{stop(c,CLOSED.policy);}
  });
  json(c,{kind:'hello',generation:c.generation});
  attach(c);
 }
 const onUpgrade=(req:IncomingMessage,socket:Duplex,head:Buffer)=>{
  let url:URL;try{url=new URL(req.url??'',origin);}catch{refuse(socket,404);return;}
  if(url.origin!==origin || !['/ws/control','/ws/frames'].includes(url.pathname)){refuse(socket,404);return;}
  if(req.headers.origin!==origin){refuse(socket,403);return;}
  const owner=owners.get(req.headers.cookie);
  if(!owner){refuse(socket,401);return;}
  if(url.pathname==='/ws/control'){
   if(url.search){refuse(socket,404);return;}
   controlServer.handleUpgrade(req,socket,head,ws=>start(ws,owner));return;
  }
  const c=current;
  if(!c || c.owner!==owner || url.searchParams.get('generation')!==String(c.generation)){refuse(socket,409);return;}
  frameServer.handleUpgrade(req,socket,head,ws=>{
   if(current!==c){end(ws,CLOSED.replaced);return;}
   end(c.frames,CLOSED.replaced);c.frames=ws;prepare(ws);c.pending=c.latest;
   ws.on('message',()=>end(ws,CLOSED.policy));
   sendLatest(c);
  });
 };
 server.on('upgrade',onUpgrade);
 function sendLatest(c:Controller){
  if(c.pending && c.frames?.readyState===WebSocket.OPEN && c.frames.bufferedAmount===0){
   const frame=c.pending;c.pending=undefined;safeSend(c.frames,frame);
  }
 }
 worker.onMessage(m=>{
  if(m.kind==='ended'){
   if(ending&&m.sessionId===ending.sessionId&&m.generation===ending.generation){
    clearTimeout(ending.timer);ending=null;
    if(current)attach(current);
   }
   return;
  }
  const c=current;if(!c || m.generation!==c.generation)return;
  if(m.kind==='state'){
   if(m.activeTabId!==c.activeTabId || m.viewportSeq!==c.viewportSeq){c.pending=c.latest=undefined;c.copy=undefined;}
   c.activeTabId=typeof m.activeTabId==='string'?m.activeTabId:null;
   c.viewportSeq=typeof m.viewportSeq==='number'?m.viewportSeq:0;
   json(c,m);return;
  }
  if(m.kind==='clipboardResult'){
   const copy=c.copy;
   if(!copy||copy.reqId!==m.reqId||copy.tabId!==c.activeTabId||copy.viewportSeq!==c.viewportSeq)return;
   c.copy=undefined;
   if(copy.expiresAt>=Date.now()&&(m.text===null||(typeof m.text==='string'&&Buffer.byteLength(m.text)<=INPUT_LIMIT))){
    json(c,{kind:'clipboardResult',generation:c.generation,reqId:copy.reqId,text:m.text});
   }
   return;
  }
  if(m.kind==='ack'||m.kind==='error'){
   if(m.kind==='error'&&c.copy?.seq===m.seq)c.copy=undefined;
   json(c,m);return;
  }
  if(m.kind!=='frame'||m.tabId!==c.activeTabId||m.viewportSeq!==c.viewportSeq||typeof m.jpeg!=='string'||m.jpeg.length>Math.ceil(FRAME_LIMIT/3)*4)return;
  try{
   const header={generation:m.generation,tabId:m.tabId,viewportSeq:m.viewportSeq,frameSeq:m.frameSeq,width:m.width,height:m.height} as FrameHeader;
   c.pending=c.latest=encodeFrame(header,Buffer.from(m.jpeg,'base64'));
   sendLatest(c);
  }catch{/* discard malformed frame */}
 });
 const flush=setInterval(()=>{if(current)sendLatest(current);},35);flush.unref();
 const heartbeat=setInterval(()=>{
  owners.current();
  for(const ws of [...controlServer.clients,...frameServer.clients] as AliveSocket[]){
   if(ws.alive===false){ws.terminate();continue;}ws.alive=false;
   if(ws.readyState===WebSocket.OPEN)ws.ping();
  }
 },15_000);heartbeat.unref();
 return {
  expire(session:Owner){
   if(current?.owner===session)stop(current,CLOSED.revoked,false);
   if(lastSessionId===session.id){
    lastSessionId=null;
    const timer=setTimeout(()=>worker.reset?.(),4000);timer.unref();
    ending={sessionId:session.id,generation,timer};
    if(!worker.send({kind:'end',generation,sessionId:session.id})){
     clearTimeout(timer);ending=null;worker.reset?.();
    }
   }
  },
  close(){
   clearInterval(flush);clearInterval(heartbeat);server.off('upgrade',onUpgrade);
   if(ending)clearTimeout(ending.timer);
   for(const ws of [...controlServer.clients,...frameServer.clients])ws.terminate();
   controlServer.close();frameServer.close();worker.close();
  }
 };
}
