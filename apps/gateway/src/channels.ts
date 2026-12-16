import type {IncomingMessage,Server} from 'node:http';
import type {Duplex} from 'node:stream';
import WebSocket,{WebSocketServer} from 'ws';
import {decodeUploadChunk,encodeFrame,FRAME_LIMIT,IMAGE_LIMIT,INPUT_LIMIT,isPng,parseControl,WIRE_LIMIT,type FrameHeader} from '../../../packages/protocol/src/index.js';
import type {Owner,OwnerSessions} from './auth.js';
import type {WorkerMessage,WorkerTransport} from './worker-client.js';

interface Upload{id:string;total:number;size:number;next:number;bytes:number;parts:Buffer[];done:boolean}
interface Controller{
 owner:Owner;control:WebSocket;frames?:WebSocket;generation:number;seq:number;
 viewportSeq:number;activeTabId:string|null;pending?:Buffer;pendingSeq:number;latest?:Buffer;latestSeq:number;windowStart:number;messages:number;wireBytes:number;
 inflight:{seq:number;at:number}[];ackStart:number;acks:number;
 copy?:{reqId:string;seq:number;tabId:string;viewportSeq:number;expiresAt:number};
 upload?:Upload;uploadStart:number;uploadBytes:number;
}
type AliveSocket=WebSocket & {alive?:boolean};
const CLOSED={replaced:4409,revoked:4401,policy:1008,network:1012};
// Heavy pages slow the remote input path. Above the soft budgets redundant motion is shed;
// only the hard budgets, which no genuine client reaches, still end the channel.
const SOFT_MESSAGES=240,HARD_MESSAGES=2400,SOFT_BYTES=1024*1024,HARD_BYTES=8*1024*1024,WORKER_SHED=1024*1024;
const UPLOAD_WINDOW=60_000,UPLOAD_BUDGET=4*IMAGE_LIMIT;
// The owner acknowledges each painted frame. At most two frames travel unacknowledged, so a slow or distant
// link never builds seconds of queued video in socket buffers: only the newest frame waits here instead.
// A hidden owner tab stops acknowledging; after the timeout one frame at a time keeps it roughly current.
const MAX_INFLIGHT=2,ACK_TIMEOUT=2500,MAX_ACKS=240;
const motion=(m:{kind:string;action?:string})=>m.kind==='wheel'||m.kind==='pointer'&&m.action==='move';
// Browser UI notices the worker derives from the page; bounded so the control channel never carries bulk data.
const uiNotice=new Set(['contextMenu','findResult','shortcut','cursor','hover']);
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
 const json=(c:Controller,message:WorkerMessage,optional=false)=>{
  const queued=c.control.bufferedAmount;
  if(optional&&queued>256*1024)return;
  if(queued>1024*1024){stop(c,CLOSED.network);return;}
  safeSend(c.control,JSON.stringify(message));
 };
 function stop(c:Controller,code:number,detach=true){
  if(current===c){
   current=null;
   if(detach&&lastSessionId===c.owner.id&&!worker.send({kind:'detach',generation:c.generation,sessionId:c.owner.id}))worker.reset?.();
  }
  c.pending=c.latest=undefined;c.copy=undefined;c.upload=undefined;c.inflight=[];
  end(c.control,code);end(c.frames,code);
 }
 function receiveChunk(c:Controller,raw:Buffer,now:number){
  let chunk;try{chunk=decodeUploadChunk(raw);}catch{return false;}
  if(now-c.uploadStart>=UPLOAD_WINDOW){c.uploadStart=now;c.uploadBytes=0;}
  c.uploadBytes+=chunk.bytes.length;if(c.uploadBytes>UPLOAD_BUDGET)return false;
  const {uploadId,index,total,size}=chunk.header;
  if(index===0)c.upload={id:uploadId,total,size,next:0,bytes:0,parts:[],done:false};
  const u=c.upload;
  // An inconsistent stream drops only the upload; the paste request then reports failure.
  if(!u||u.done||u.id!==uploadId||u.total!==total||u.size!==size||u.next!==index||u.bytes+chunk.bytes.length>size){c.upload=undefined;return true;}
  u.parts.push(Buffer.from(chunk.bytes));u.bytes+=chunk.bytes.length;u.next++;
  if(u.next===total){if(u.bytes===size)u.done=true;else c.upload=undefined;}
  return true;
 }
 function takeUpload(c:Controller,uploadId:string){
  const u=c.upload;c.upload=undefined;
  if(!u||!u.done||u.id!==uploadId)return null;
  const png=Buffer.concat(u.parts,u.bytes);return isPng(png)?png:null;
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
  const c:Controller={owner,control:ws,generation:++generation,seq:0,viewportSeq:0,activeTabId:null,pendingSeq:0,latestSeq:0,windowStart:Date.now(),messages:0,wireBytes:0,inflight:[],ackStart:Date.now(),acks:0,uploadStart:Date.now(),uploadBytes:0};
  current=c; owners.touch(owner); prepare(ws);
  ws.on('close',()=>{if(current===c)stop(c,CLOSED.network);});
  ws.on('message',(data,binary)=>{
   if(current!==c || owners.current()!==owner)return;
   const now=Date.now();if(now-c.windowStart>=1000){c.windowStart=now;c.messages=0;c.wireBytes=0;}
   if(++c.messages>HARD_MESSAGES || Array.isArray(data)){stop(c,CLOSED.policy);return;}
   const raw=Buffer.isBuffer(data)?data:Buffer.from(data);
   if(binary){if(!receiveChunk(c,raw,now))stop(c,CLOSED.policy);return;}
   c.wireBytes+=raw.byteLength;
   if(c.wireBytes>HARD_BYTES){stop(c,CLOSED.policy);return;}
   let msg;try{msg=parseControl(raw.toString('utf8'));}catch{stop(c,CLOSED.policy);return;}
   if(msg.generation!==c.generation || msg.seq<=c.seq)return;
   c.seq=msg.seq;
   if('viewportSeq' in msg && (msg.viewportSeq!==c.viewportSeq||msg.tabId!==c.activeTabId))return;
   if(motion(msg)&&(c.messages>SOFT_MESSAGES||c.wireBytes>SOFT_BYTES||(worker.backlog?.()??0)>WORKER_SHED))return;
   owners.touch(owner);
   if(['viewport','navigate','back','forward','reload','tab.activate','tab.new','tab.close'].includes(msg.kind))c.copy=undefined;
   if(msg.kind==='clipboard.copy'||msg.kind==='clipboard.cut')c.copy={reqId:msg.reqId,seq:msg.seq,tabId:msg.tabId,viewportSeq:msg.viewportSeq,expiresAt:now+2500};
   let forward:WorkerMessage=msg;
   if(msg.kind==='clipboard.image'){
    const png=takeUpload(c,msg.uploadId);
    if(!png){json(c,{kind:'error',generation:c.generation,seq:msg.seq,message:'Image upload incomplete.'},true);return;}
    forward={kind:'clipboard.image',generation:msg.generation,seq:msg.seq,tabId:msg.tabId,viewportSeq:msg.viewportSeq,reqId:msg.reqId,png:png.toString('base64')};
   }
   if(!worker.send(forward)){
    if(lastSessionId===c.owner.id){stop(c,CLOSED.network,false);worker.reset?.();}
    else json(c,{kind:'error',generation:c.generation,seq:msg.seq,message:'Trình duyệt OCI chưa sẵn sàng.'});
   }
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
   end(c.frames,CLOSED.replaced);c.frames=ws;prepare(ws);c.pending=c.latest;c.pendingSeq=c.latestSeq;c.inflight=[];
   // The only client message on this socket is the decimal sequence of a painted frame.
   ws.on('message',(data,binary)=>{
    if(current!==c||c.frames!==ws)return;
    const raw=Array.isArray(data)?null:Buffer.isBuffer(data)?data:Buffer.from(data);
    const text=raw&&!binary&&raw.length<=16?raw.toString('latin1'):'';
    const now=Date.now();if(now-c.ackStart>=1000){c.ackStart=now;c.acks=0;}
    if(!/^\d{1,15}$/.test(text)||++c.acks>MAX_ACKS){end(ws,CLOSED.policy);return;}
    const seq=Number(text);c.inflight=c.inflight.filter(f=>f.seq>seq);sendLatest(c);
   });
   sendLatest(c);
  });
 };
 server.on('upgrade',onUpgrade);
 function sendLatest(c:Controller){
  if(!c.pending||c.frames?.readyState!==WebSocket.OPEN||c.frames.bufferedAmount>0)return;
  const now=Date.now();
  if(c.inflight.length>=MAX_INFLIGHT){if(now-c.inflight[0].at<ACK_TIMEOUT)return;c.inflight=[];}
  const frame=c.pending;c.pending=undefined;c.inflight.push({seq:c.pendingSeq,at:now});safeSend(c.frames,frame);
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
  // Each input is acknowledged as in the original protocol (smoke and live gates rely on it), but an ACK is
  // optional: on a backed-up owner link it is dropped instead of ending the session.
  if(m.kind==='ack'){json(c,m,true);return;}
  if(m.kind==='error'){
   if(c.copy?.seq===m.seq)c.copy=undefined;
   json(c,m,true);return;
  }
  if(m.kind==='notice'){
   if(typeof m.message==='string')json(c,{kind:'notice',generation:c.generation,message:m.message.slice(0,300)},true);
   return;
  }
  if(uiNotice.has(m.kind as string)){
   if(m.tabId===c.activeTabId&&(m.kind!=='contextMenu'||m.viewportSeq===c.viewportSeq)&&JSON.stringify(m).length<=8192)json(c,m,true);
   return;
  }
  if(m.kind!=='frame'||m.tabId!==c.activeTabId||m.viewportSeq!==c.viewportSeq||typeof m.jpeg!=='string'||m.jpeg.length>Math.ceil(FRAME_LIMIT/3)*4)return;
  try{
   const header={generation:m.generation,tabId:m.tabId,viewportSeq:m.viewportSeq,frameSeq:m.frameSeq,width:m.width,height:m.height} as FrameHeader;
   c.pending=c.latest=encodeFrame(header,Buffer.from(m.jpeg,'base64'));c.pendingSeq=c.latestSeq=header.frameSeq;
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
