import {createServer,request} from 'node:https';
import {request as upstreamRequest} from 'node:http';
import {createConnection} from 'node:net';
import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import WebSocket from 'ws';

export const ORIGIN='https://jarvis-browser.158.180.59.36.sslip.io';
const HOST=new URL(ORIGIN).hostname;
const LOOP='127.0.0.1';
const FRAME_MAX=2*1024*1024;
const AUTH=/^__Host-jb-owner=[A-Za-z0-9_-]{43}$/;
const limits={http:4000,render:25000,maxHold:180};
class SmokeError extends Error{}
function ensure(ok,label){if(!ok)throw new SmokeError(label);}
function withinPort(p){return Number.isInteger(p)&&p>=1024&&p<=65535;}
const safeCookie=v=>typeof v==='string'&&AUTH.test(v);
const origins=new Set([ORIGIN,'https://wrong-origin.invalid']);
const api=(m,p)=>typeof p==='string'&&(
 (m==='GET'&&(p==='/api/session'||p==='/healthz'))||
 (m==='POST'&&(p==='/api/login'||p==='/api/logout')));
const upgraded=p=>p==='/ws/control'||/^\/ws\/frames\?generation=[1-9][0-9]{0,15}$/.test(p??'');

function privateBridge(cert,key,upstreamPort){
 const peers=new Set();
 const add=s=>{peers.add(s);s.once('close',()=>peers.delete(s));return s;};
 const common=req=>{
  const headers={Host:HOST,'X-Forwarded-Proto':'https'};
  if(origins.has(req.headers.origin))headers.Origin=req.headers.origin;
  if(safeCookie(req.headers.cookie))headers.Cookie=req.headers.cookie;
  return headers;
 };
 const listener=createServer({cert,key,minVersion:'TLSv1.2',maxHeaderSize:8192,requestTimeout:limits.http,headersTimeout:limits.http},(req,res)=>{
  const n=req.headers['content-length']??'0';
  if(!api(req.method,req.url)||req.headers['transfer-encoding']||!/^(0|[1-9][0-9]{0,3})$/.test(n)||Number(n)>4096){
   res.writeHead(404,{Connection:'close'});res.end();return;
  }
  const headers={...common(req),Connection:'close'};
  if(req.method==='POST'){headers['Content-Type']='application/json';headers['Content-Length']=n;}
  const out=upstreamRequest({hostname:LOOP,port:upstreamPort,method:req.method,path:req.url,headers,timeout:limits.http,agent:false},raw=>{
   const copy={Connection:'close'};
   for(const h of ['set-cookie','content-type','cache-control'])if(raw.headers[h])copy[h]=raw.headers[h];
   res.writeHead(raw.statusCode??502,copy);
   raw.on('error',()=>res.destroy());raw.pipe(res);
  });
  out.on('timeout',()=>out.destroy());
  out.on('error',()=>{if(!res.headersSent){res.writeHead(502);res.end();}else res.destroy();});
  req.on('error',()=>out.destroy());res.on('close',()=>out.destroy());req.pipe(out);
 });
 listener.on('connection',s=>add(s));
 listener.on('upgrade',(req,client,head)=>{
  const k=req.headers['sec-websocket-key'];
  if(!upgraded(req.url)||req.method!=='GET'||req.headers['sec-websocket-version']!=='13'||
     typeof k!=='string'||!/^[A-Za-z0-9+/]{22}==$/.test(k)||head.length>1024){client.destroy();return;}
  const remote=add(createConnection({host:LOOP,port:upstreamPort}));
  client.on('error',()=>remote.destroy());remote.on('error',()=>client.destroy());
  client.once('close',()=>remote.destroy());remote.once('close',()=>client.destroy());
  remote.setTimeout(35000,()=>remote.destroy());
  remote.once('connect',()=>{
   const headers={...common(req),Upgrade:'websocket',Connection:'Upgrade','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':k};
   remote.write('GET '+req.url+' HTTP/1.1\r\n'+Object.entries(headers).map(([n,v])=>n+': '+v).join('\r\n')+'\r\n\r\n');
   if(head.length)remote.write(head);
   client.pipe(remote);remote.pipe(client);
  });
 });
 return {listener,close:async()=>{
  const done=new Promise(r=>listener.close(()=>r()));
  for(const s of peers)s.destroy();
  await done;
 }};
}
function httpsCall(port,cert,method,path,{cookie,origin=ORIGIN,body}={}){
 return new Promise((ok,no)=>{
  const outbound={Origin:origin,Host:HOST};
  if(cookie)outbound.Cookie=cookie;
  if(body){outbound['Content-Type']='application/json';outbound['Content-Length']=Buffer.byteLength(body);}
  const q=request({hostname:LOOP,port,servername:HOST,ca:cert,method,path,headers:outbound,timeout:limits.http,agent:false,rejectUnauthorized:true},res=>{
   const chunks=[];let n=0;
   res.on('error',no);res.on('data',b=>{
    n+=b.length;if(n>16384){res.destroy(new SmokeError('response exceeded smoke bound'));return;}chunks.push(b);
   });
   res.once('end',()=>ok({status:res.statusCode,headers:res.headers,data:Buffer.concat(chunks)}));
  });
  q.once('timeout',()=>q.destroy(new SmokeError('HTTPS operation timed out')));q.once('error',no);
  q.end(body);
 });
}
function wsOptions(cert,cookie,origin=ORIGIN){
 const headers={Origin:origin,Host:HOST};
 if(cookie)headers.Cookie=cookie;
 return {headers,servername:HOST,ca:cert,rejectUnauthorized:true,handshakeTimeout:limits.http,followRedirects:false,perMessageDeflate:false,maxPayload:FRAME_MAX+1030};
}
function denied(url,opts,status){
 return new Promise((ok,no)=>{
  const ws=new WebSocket(url,opts);
  ws.on('error',no);
  ws.once('open',()=>{ws.terminate();no(new SmokeError('unauthorized upgrade unexpectedly opened'));});
  ws.once('unexpected-response',(_req,res)=>{
   const code=res.statusCode;res.on('error',no);res.resume();
   res.once('end',()=>code===status?ok():no(new SmokeError('incorrect WSS denial status')));
  });
 });
}
function channel(url,opts,limit){
 const ws=new WebSocket(url,opts);
 const queue=[];let closed,failed=false,opened=false;
 ws.on('open',()=>{opened=true;});
 ws.on('error',()=>{failed=true;});
 ws.on('close',code=>{closed=code;});
 ws.on('message',(data,binary)=>{if(queue.length>=limit)queue.shift();queue.push({data,binary});});
 return {ws,queue,get closed(){return closed;},get failed(){return failed;},get opened(){return opened;}};
}
async function until(fn,label,max=limits.render,signal){
 const deadline=Date.now()+max;
 while(Date.now()<deadline){
  if(signal?.aborted)throw new SmokeError('aborted before completing smoke');
  const r=fn();if(r!==undefined&&r!==false)return r;
  await sleep(25);
 }
 throw new SmokeError(label);
}
function packet(q){
 if(q.binary||!Buffer.isBuffer(q.data)||q.data.length>65536)return null;
 try{return JSON.parse(q.data);}catch{return null;}
}
function envelope(q){
 const b=q.data;if(!q.binary||!Buffer.isBuffer(b)||b.length<9||b.length>FRAME_MAX+1028)return null;
 const n=b.readUInt32BE(0);
 if(n<2||n>1024||n>b.length-8)return null;
 if(b[4+n]!==255||b[5+n]!==216||b.at(-2)!==255||b.at(-1)!==217)return null;
 try{return JSON.parse(b.subarray(4,4+n));}catch{return null;}
}

export async function exercise({cert,key,password,upstreamPort,holdSeconds=0,ready=()=>{},signal}){
 ensure(withinPort(upstreamPort)&&Number.isInteger(holdSeconds)&&holdSeconds>=0&&holdSeconds<=limits.maxHold,'invalid smoke configuration');
 ensure(typeof password==='string'&&/^[a-f0-9]{48}$/.test(password),'expected a newly generated 24-byte hex test password');
 const bridge=privateBridge(cert,key,upstreamPort);
 let cookie,control,frames,listenPort,loggedOut=false;
 try{
  await new Promise((ok,no)=>{bridge.listener.once('error',no);bridge.listener.listen(0,LOOP,ok);});
  listenPort=bridge.listener.address().port;
  const wss='wss://'+LOOP+':'+listenPort;
  const http=(method,path,options)=>httpsCall(listenPort,cert,method,path,options);
  const health=await http('GET','/healthz');
  ensure(health.status===200&&JSON.parse(health.data).status==='ok','gateway or worker health failed');
  const anon=await http('GET','/api/session');
  ensure(anon.status===200&&JSON.parse(anon.data).authenticated===false,'anonymous session check failed');
  const deniedLogin=await http('POST','/api/login',{origin:'https://wrong-origin.invalid',body:'{}'});
  ensure(deniedLogin.status===403,'cross-origin login was not denied');
  for(const path of ['/ws/control','/ws/frames?generation=1'])await denied(wss+path,wsOptions(cert,undefined),401);
  const login=await http('POST','/api/login',{body:JSON.stringify({password})});
  const set=login.headers['set-cookie'];
  ensure(login.status===200&&Array.isArray(set)&&set.length===1,'synthetic fixture login failed');
  const pieces=set[0].split(';').map(x=>x.trim());cookie=pieces.shift();
  const attrs=new Set(pieces.map(s=>s.toLowerCase()));
  ensure(safeCookie(cookie)&&attrs.has('secure')&&attrs.has('httponly')&&attrs.has('samesite=strict')&&attrs.has('path=/')&&![...attrs].some(x=>x.startsWith('domain=')),'owner cookie flags failed');
  const authed=await http('GET','/api/session',{cookie});
  ensure(authed.status===200&&JSON.parse(authed.data).authenticated===true,'authenticated session check failed');
  for(const path of ['/ws/control','/ws/frames?generation=1'])await denied(wss+path,wsOptions(cert,cookie,'https://wrong-origin.invalid'),403);
  const opts=wsOptions(cert,cookie);
  control=channel(wss+'/ws/control',opts,32);
  let gen,initial,ack,resized,validFrame;
  function readControl(){
   if(control.failed||control.closed!==undefined)throw new SmokeError('control websocket unexpectedly disconnected');
   for(const q of control.queue.splice(0)){
    const m=packet(q);if(!m)continue;
    if(m.kind==='hello'&&Number.isSafeInteger(m.generation)&&m.generation>0)gen=m.generation;
    if(m.kind==='error')throw new SmokeError('worker did not open blank viewport or process smoke input');
    if(m.kind==='ack'&&m.generation===gen&&m.seq===1)ack=true;
    if(m.kind==='state'&&m.generation===gen && typeof m.activeTabId==='string'&&Array.isArray(m.tabs)&&
        m.tabs.some(t=>t.id===m.activeTabId&&t.url==='about:blank') && Number.isSafeInteger(m.viewportSeq)){
     if(!initial)initial=m;
     if(m.width===640&&m.height===360&&m.viewportSeq>initial.viewportSeq)resized=m;
    }
   }
  }
  await until(()=>{readControl();return gen&&initial;},'no initial about:blank Chromium state',limits.render,signal);
  await denied(wss+'/ws/frames?generation='+(gen+1),opts,409);
  frames=channel(wss+'/ws/frames?generation='+gen,opts,4);
  await until(()=>{if(frames.failed||frames.closed!==undefined)throw new SmokeError('frames WebSocket did not open');return frames.opened;},'frames WebSocket open timeout',limits.http,signal);
  if(control.ws.readyState!==WebSocket.OPEN)throw new SmokeError('control WebSocket is not open');
  control.ws.send(JSON.stringify({kind:'viewport',generation:gen,seq:1,width:640,height:360}));
  await until(()=>{
   readControl();
   if(frames.failed||frames.closed!==undefined)throw new SmokeError('frames WebSocket unexpectedly disconnected');
   if(!resized)return false;
   for(const q of frames.queue.splice(0)){
    const m=envelope(q);if(m?.generation===gen&&m.tabId===resized.activeTabId&&m.viewportSeq===resized.viewportSeq&&
     m.width===640&&m.height===360&&Number.isSafeInteger(m.frameSeq)&&m.frameSeq>0)validFrame=true;
   }
   return ack&&validFrame;
  },'no matching real Chromium JPEG or viewport ACK',limits.render,signal);
  ready();
  if(holdSeconds){
   const end=Date.now()+holdSeconds*1000;
   while(Date.now()<end&&!signal?.aborted){
    readControl();
    ensure(!frames.failed&&frames.closed===undefined,'frame channel closed during live gate window');
    await sleep(250);
   }
  }
  const logout=await http('POST','/api/logout',{cookie,body:'{}'});
  ensure(logout.status===204,'logout failed');loggedOut=true;
  await until(()=>control.closed!==undefined&&frames.closed!==undefined,'both websockets did not revoke',limits.http);
  ensure(control.closed===4401&&frames.closed===4401,'unexpected websocket revocation code');
  await denied(wss+'/ws/control',opts,401);
  ensure(!signal?.aborted,'aborted after closing the smoke session');
 }finally{
  if(!loggedOut&&safeCookie(cookie)&&listenPort)await httpsCall(listenPort,cert,'POST','/api/logout',{cookie,body:'{}'}).catch(()=>{});
  control?.ws.terminate();frames?.ws.terminate();
  await bridge.close();
 }
}
async function input(dir,name,max){
 const path=join(dir,name);const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const s=await f.stat();
  ensure(s.isFile()&&(s.uid===0||s.uid===process.getuid())&&(s.mode&0o077)===0&&s.size>0&&s.size<=max,'fixture file ownership, mode or size is unsafe');
  return await f.readFile();
 }finally{await f.close();}
}
async function cli(){
 ensure(process.platform==='linux'&&process.env.JB_PRIVATE_SMOKE_APPROVED==='1','Linux private staging only; explicit approval flag required');
 const [folder,seconds='90']=process.argv.slice(2);
 ensure(!!folder&&process.argv.length<=4&&/^(0|[1-9][0-9]{0,2})$/.test(seconds)&&Number(seconds)<=limits.maxHold,'usage: private-wss-smoke.mjs STAGE_DIR [HOLD_SECONDS <= 180]');
 const dir=resolve(folder);const s=await lstat(dir);
 ensure(s.isDirectory()&&(s.uid===0||s.uid===process.getuid())&&(s.mode&0o077)===0,'stage directory must be owned and mode 0700');
 const secret=await input(dir,'owner-pass',64);
 const key=await input(dir,'tls-key.pem',16384);const cancel=new AbortController();
 const stop=()=>cancel.abort();process.once('SIGTERM',stop);process.once('SIGINT',stop);
 try{
  await exercise({cert:await input(dir,'tls-cert.pem',16384),key,password:secret.toString('utf8').trim(),upstreamPort:18479,
   signal:cancel.signal,holdSeconds:Number(seconds),ready:()=>console.log('READY_FOR_LIVE_GATE: authenticated private browser frame observed')});
  console.log('PASS: private TLS origin/auth, control ACK, matching Chromium frame, logout and revocation');
 }finally{secret.fill(0);key.fill(0);process.off('SIGTERM',stop);process.off('SIGINT',stop);}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
 cli().catch(e=>{console.error('BLOCKED: '+(e instanceof SmokeError?e.message:'private smoke transport or fixture error'));process.exitCode=1;});
