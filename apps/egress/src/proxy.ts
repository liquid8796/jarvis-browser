import http, {type IncomingHttpHeaders,type IncomingMessage,type OutgoingHttpHeaders,type ServerResponse} from 'node:http';
import net from 'node:net';
import {networkInterfaces} from 'node:os';
import {pathToFileURL} from 'node:url';
import {Transform} from 'node:stream';
import {approveDestination,canonicalIp,compileDeniedCidrs,deny,isGlobalIp,isInternalEndpoint,parseAuthority,type ApprovedTarget,type ResolveAll} from './policy.ts';
import {makeResolver} from './resolver.ts';

interface ProxyOptions {
  bind?:string;
  workerIp:string;
  deniedHostIps:readonly string[];
  deniedCidrs?:readonly string[];
  dnsServers?:readonly string[];
}
interface Transport {
  resolveAll?:ResolveAll;
  dial?:(approved:ApprovedTarget)=>net.Socket;
}
const HEADER_BYTES=16*1024, BODY_BYTES=2*1024*1024, TUNNEL_BYTES=256*1024*1024;
const CONNECT_MS=7000, IDLE_MS=90000, LIFE_MS=30*60*1000;
const MAX_ACTIVE=96;
const methods=new Set(['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']);
const hops=new Set(['connection','keep-alive','te','trailer','transfer-encoding','upgrade','forwarded','via','x-real-ip','alt-svc','http2-settings']);
function tokens(h:IncomingHttpHeaders) {
  return [h.connection,h['proxy-connection']].flat().filter(x=>typeof x==='string')
    .flatMap(x=>x.split(',').map(y=>y.trim().toLowerCase()).filter(Boolean));
}
function endToEnd(h:IncomingHttpHeaders):OutgoingHttpHeaders{
  const banned=new Set([...hops,...tokens(h)]);
  const out:OutgoingHttpHeaders=Object.create(null);
  for(const [k,v] of Object.entries(h)){
    if(v!==undefined && !banned.has(k) && !k.startsWith('proxy-') && !k.startsWith('x-forwarded-'))out[k]=v;
  }
  return out;
}
function requestHost(req:IncomingMessage,port:80|443){
  const hostHeaders=req.rawHeaders.filter((k,i)=>i%2===0 && k.toLowerCase()==='host');
  if(req.rawHeaders.length>256 || hostHeaders.length!==1 || !req.headers.host || req.headers.upgrade ||
    tokens(req.headers).some(k=>['host','content-length','transfer-encoding','upgrade'].includes(k)))deny();
  return parseAuthority(req.headers.host,port);
}
function httpTarget(req:IncomingMessage){
  const uri=req.url??'';
  if(!methods.has(req.method??'') || uri.length>8192 || /[^\x21-\x7e]|[#\\]/.test(uri))deny();
  const parts=/^http:\/\/([^/?#]+)([/?][^#]*)?$/i.exec(uri);
  if(!parts)deny();
  const hostname=parseAuthority(parts[1]!,80);
  if(requestHost(req,80)!==hostname)deny();
  const rest=parts[2]??'/';
  return {hostname,path:rest.startsWith('?')?'/'+rest:rest};
}
function rejectHttp(res:ServerResponse,code:number){
  if(res.headersSent){res.destroy();return;}
  if(res.destroyed)return;
  res.shouldKeepAlive=false;
  res.writeHead(code,{'connection':'close','content-length':'0','cache-control':'no-store'});
  res.end();
}
function rejectTunnel(socket:net.Socket,code:number){
  if(!socket.destroyed)socket.end('HTTP/1.1 '+code+' '+(http.STATUS_CODES[code]??'Denied')+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',()=>socket.destroy());
}
function internalEndpoints(bindInput:string|undefined,workerInput:string){
  const bind=bindInput===undefined?undefined:canonicalIp(bindInput);
  const workerIp=canonicalIp(workerInput);
  // Fixed veth tuple enforced by the deployment firewall. This exception is
  // for listener/peer config only; destination policy still denies 198.18/15.
  if(bind==='198.18.235.1' && workerIp==='198.18.235.2')return {bind,workerIp};
  if((bind!==undefined && !isInternalEndpoint(bind)) || !isInternalEndpoint(workerIp))deny();
  return {bind,workerIp};
}
export function readEgressConfig(env:NodeJS.ProcessEnv) {
  const {bind,workerIp}=internalEndpoints(env.JB_EGRESS_BIND??'',env.JB_EGRESS_WORKER_IP??'');
  if(!bind)deny();
  const rawPort=env.JB_EGRESS_PORT??'';
  if(!/^[1-9][0-9]{0,4}$/.test(rawPort)||+rawPort>65535)deny();
  const ips=(value:string|undefined)=>(value??'').split(',').map(s=>canonicalIp(s.trim()));
  const deniedHostIps=ips(env.JB_EGRESS_DENY_IPS), dnsServers=ips(env.JB_EGRESS_DNS);
  const deniedCidrs=env.JB_EGRESS_DENY_CIDRS ? env.JB_EGRESS_DENY_CIDRS.split(',').map(cidr=>cidr.trim()) : [];
  const deniedNetwork=compileDeniedCidrs(deniedCidrs);
  if(deniedHostIps.length>128 || !deniedHostIps.some(isGlobalIp) || dnsServers.length>3 ||
     dnsServers.some(s=>net.isIP(s)!==4 || !isGlobalIp(s) || deniedHostIps.includes(s) || deniedNetwork(s,4)))deny();
  return {bind,port:Number(rawPort),workerIp,deniedHostIps,dnsServers,...(deniedCidrs.length?{deniedCidrs}:{})};
}
function ownAddresses() {
  return Object.values(networkInterfaces()).flatMap(list=>(list??[]).map(i=>i.address.split('%')[0]!));
}
// Always pass a numeric address and fixed port into the kernel. No connection
// pool, client-chosen resolver, proxy chain, automatic redirect, or fallback dial.
function dialLiteral(t:ApprovedTarget) {
  if(net.isIP(t.address)!==t.family)deny();
  return net.connect({host:t.address,port:t.port,family:t.family,autoSelectFamily:false,
    lookup:()=>deny()});
}
function byteLimit(max:number){
  let total=0;
  return new Transform({transform(chunk:Buffer,_encoding,cb){
    total+=chunk.length;
    if(total>max)cb(new Error('Transfer limit'));else cb(null,chunk);
  }});
}
function timer(ms:number,cb:()=>void){const id=setTimeout(cb,ms);id.unref();return id;}
export function createEgressProxy(opts:ProxyOptions,transport:Transport={}):http.Server{
  const {workerIp}=internalEndpoints(opts.bind,opts.workerIp);
  const denied=opts.deniedHostIps.map(canonicalIp);
  if(!denied.some(isGlobalIp))deny();
  const deniedNetwork=compileDeniedCidrs(opts.deniedCidrs??[]);
  if(opts.dnsServers?.some(s=>deniedNetwork(s,4)))deny();
  const resolve=transport.resolveAll??makeResolver(opts.dnsServers??[]);
  const dial=transport.dial??dialLiteral;
  // A client disappearing does not cancel c-ares instantly. Bound unresolved
  // decisions independently of the number of live HTTP sockets.
  let pendingApprovals=0;
  const approve=async(hostname:string,port:80|443)=>{
    if(pendingApprovals>=MAX_ACTIVE)deny();
    pendingApprovals++;
    try{return await approveDestination(hostname,port,resolve,[...denied,...ownAddresses()],deniedNetwork);}
    finally{pendingApprovals--;}
  };
  function fromWorker(socket:net.Socket){
    try{return !!socket.remoteAddress && canonicalIp(socket.remoteAddress)===workerIp;}
    catch{return false;}
  }
  // Fixed burst budget for the single worker, no attacker-controlled maps.
  let tokensLeft=180,last=performance.now(),active=0;
  function acquire(){
    const now=performance.now();
    tokensLeft=Math.min(180,tokensLeft+(now-last)*0.12);last=now;
    if(active>=MAX_ACTIVE || tokensLeft<1)return false;
    tokensLeft--;active++;return true;
  }
  function releaseOn(closeOn:IncomingMessage['socket']|ServerResponse){
    let released=false;
    const release=()=>{if(!released){released=true;active--;}};
    closeOn.once('close',release);return release;
  }
  const server=http.createServer({maxHeaderSize:HEADER_BYTES,headersTimeout:8000,requestTimeout:30000,
    connectionsCheckingInterval:1000,keepAliveTimeout:2000});
  server.maxHeadersCount=0; // Do not truncate silently: enforce count after the byte-bounded parse.
  server.maxRequestsPerSocket=1;server.maxConnections=MAX_ACTIVE;
  server.prependListener('connection',(socket:net.Socket)=>{
    socket.on('error',()=>socket.destroy());
    if(!fromWorker(socket)){socket.destroy();return;}
    socket.setTimeout(IDLE_MS,()=>socket.destroy());
  });
  server.on('checkContinue',(_req,res)=>rejectHttp(res,417));
  server.on('checkExpectation',(_req,res)=>rejectHttp(res,417));
  server.on('upgrade',(_req,socket)=>socket.destroy());
  server.on('clientError',(_err,socket)=>socket.destroy());
  server.on('request',(req,res)=>{
    res.shouldKeepAlive=false;
    if(!fromWorker(req.socket)){req.socket.destroy();return;}
    if(!acquire()){rejectHttp(res,429);return;}
    const release=releaseOn(res);
    const forward=async()=>{
      let parsed:ReturnType<typeof httpTarget>;
      let target:ApprovedTarget;
      try{
        parsed=httpTarget(req);
        if(Number(req.headers['content-length']??0)>BODY_BYTES){rejectHttp(res,413);return;}
        target=await approve(parsed.hostname,80);
      }catch{rejectHttp(res,403);return;}
      if(req.socket.destroyed || res.destroyed)return;
      let upstream:net.Socket | undefined;
      try{
        const sock=dial(target);upstream=sock;
        const expireConnect=timer(CONNECT_MS,()=>sock.destroy(new Error('Upstream timeout')));
        const expireLife=timer(LIFE_MS,()=>sock.destroy(new Error('Transfer timeout')));
        sock.once('connect',()=>clearTimeout(expireConnect));
        sock.once('close',()=>{clearTimeout(expireLife);clearTimeout(expireConnect);});
        sock.setTimeout(IDLE_MS,()=>sock.destroy(new Error('Idle timeout')));
        sock.on('error',()=>rejectHttp(res,502));
        const headers=endToEnd(req.headers);
        headers.host=net.isIP(parsed.hostname)===6?'['+parsed.hostname+']':parsed.hostname;
        headers.connection='close';
        const outgoing=http.request({hostname:target.address,port:80,family:target.family,method:req.method,
          path:parsed.path,headers,maxHeaderSize:HEADER_BYTES,createConnection:()=>sock},incoming=>{
          if(res.destroyed){incoming.destroy();return;}
          try{
            if(Number(incoming.headers['content-length']??0)>TUNNEL_BYTES){
              rejectHttp(res,502);incoming.destroy();return;
            }
            res.writeHead(incoming.statusCode??502,{...endToEnd(incoming.headers),connection:'close'});
            const download=byteLimit(TUNNEL_BYTES);
            download.on('error',()=>{incoming.destroy();res.destroy();});
            res.once('close',()=>download.destroy());
            incoming.on('error',()=>res.destroy());
            incoming.pipe(download).pipe(res);
          }catch{incoming.destroy();rejectHttp(res,502);}
        });
        const upload=byteLimit(BODY_BYTES);
        outgoing.on('error',()=>rejectHttp(res,502));
        outgoing.on('upgrade',(_res,s)=>{s.destroy();rejectHttp(res,502);});
        upload.on('error',()=>{rejectHttp(res,413);outgoing.destroy();});
        req.on('error',()=>outgoing.destroy());
        res.once('close',()=>{req.unpipe(upload);upload.destroy();outgoing.destroy();sock.destroy();});
        req.pipe(upload).pipe(outgoing);
      }catch{upstream?.destroy();rejectHttp(res,502);}
    };
    void forward().catch(()=>{release();rejectHttp(res,502);});
  });
  server.on('connect',(req,_socket,head)=>{
    const client=req.socket;
    if(!fromWorker(client)){client.destroy();return;}
    if(!acquire()){rejectTunnel(client,429);return;}
    const release=releaseOn(client);
    const connect=async()=>{
      let target:ApprovedTarget;
      try{
        const host=parseAuthority(req.url??'',443,true);
        if(requestHost(req,443)!==host || req.headers['transfer-encoding']!==undefined ||
          Number(req.headers['content-length']??0)!==0 || head.length>64*1024)deny();
        target=await approve(host,443);
      }catch{rejectTunnel(client,403);return;}
      if(client.destroyed)return;
      const upstream=dial(target);
      const expireConnect=timer(CONNECT_MS,()=>upstream.destroy(new Error('Connect timeout')));
      const expireLife=timer(LIFE_MS,()=>upstream.destroy(new Error('Tunnel timeout')));
      let started=false;
      const fromClient=byteLimit(TUNNEL_BYTES),toClient=byteLimit(TUNNEL_BYTES);
      const stop=()=>{client.destroy();upstream.destroy();};
      fromClient.on('error',stop);toClient.on('error',stop);
      upstream.setTimeout(IDLE_MS,stop);
      upstream.on('error',()=>{if(started)stop();else rejectTunnel(client,502);});
      client.once('close',()=>upstream.destroy());
      upstream.once('close',()=>{
        clearTimeout(expireConnect);clearTimeout(expireLife);
        fromClient.destroy();toClient.destroy();
        if(started)client.end();
      });
      upstream.once('connect',()=>{
        if(client.destroyed){upstream.destroy();return;}
        started=true;clearTimeout(expireConnect);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if(head.length)fromClient.write(head);
        client.pipe(fromClient).pipe(upstream);
        upstream.pipe(toClient).pipe(client);
      });
    };
    void connect().catch(()=>{release();rejectTunnel(client,502);});
  });
  return server;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const opts=readEgressConfig(process.env);
    const server=createEgressProxy(opts);
    server.once('error',()=>{console.error('Egress listener failed');process.exitCode=1;});
    server.listen({host:opts.bind,port:opts.port,ipv6Only:net.isIP(opts.bind)===6});
  }catch{console.error('Invalid egress configuration');process.exitCode=1;}
}
