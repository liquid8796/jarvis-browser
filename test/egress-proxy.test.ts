import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {createEgressProxy, readEgressConfig} from '../apps/egress/src/proxy.ts';
import type {ApprovedTarget, ResolveAll} from '../apps/egress/src/policy.ts';

const PUB='93.184.215.14';
const DNS:ResolveAll=async()=>[{address:PUB,family:4}];
async function listen(t:TestContext,s:net.Server){
 s.listen(0,'127.0.0.1'); await once(s,'listening');
 t.after(()=>new Promise<void>((resolve)=>s.close(()=>resolve())));
 return (s.address() as net.AddressInfo).port;
}
async function setup(t:TestContext,resolver:ResolveAll=DNS,allowed='127.0.0.1',deniedCidrs:readonly string[]=[]){
 const seen:{path:string,headers:http.IncomingHttpHeaders,body:string}[]=[];
 const requests:string[]=[];
 const pins:ApprovedTarget[]=[];
 const owned=http.createServer(async(req,res)=>{
  const chunks:Buffer[]=[]; for await(const chunk of req)chunks.push(Buffer.from(chunk));
  seen.push({path:req.url!,headers:req.headers,body:Buffer.concat(chunks).toString()});
  if(req.url==='/oversized')res.writeHead(200,{'content-length':'999999999'});
  else if(req.url==='/start')res.writeHead(302,{location:'http://next.fixture.dev/page'});
  else res.writeHead(200,{connection:'close, x-internal','x-internal':'secret','set-cookie':['a=1','b=2']});
  res.end('owned fixture');
 });
 const localPort=await listen(t,owned);
 const proxy=createEgressProxy({workerIp:allowed,deniedHostIps:[ '1.1.1.1' ],deniedCidrs},{
  resolveAll:async name=>{requests.push(name);return resolver(name)},
  dial:(approved)=>{pins.push({...approved});return net.connect({host:'127.0.0.1',port:localPort});}
 });
 const port=await listen(t,proxy);
 return {port,seen,requests,pins};
}
function request(port:number,path:string,host:string,method='GET',headers:Record<string,string>={},body=''){
 return new Promise<{status:number,headers:http.IncomingHttpHeaders,body:string}>((resolve,reject)=>{
  const req=http.request({hostname:'127.0.0.1',port,path,method,headers:{host,...headers},agent:false},res=>{
   const buffers:Buffer[]=[];res.on('data',b=>buffers.push(b));res.on('error',reject);
   res.on('end',()=>resolve({status:res.statusCode!,headers:res.headers,body:Buffer.concat(buffers).toString()}));
  });req.on('error',reject);req.end(body);
 });
}
async function tunnel(port:number,authority:string,host=authority) {
 const socket=net.connect(port,'127.0.0.1');
 try{
  await once(socket,'connect');socket.setTimeout(2500,()=>socket.destroy(new Error('fixture timed out')));
  socket.write('CONNECT '+authority+' HTTP/1.1\r\nHost: '+host+'\r\n\r\n');
  return await new Promise<string>((resolve,reject)=>{
   let header=''; socket.on('error',reject); socket.on('data',data=>{header+=data.toString();if(header.includes('\r\n\r\n'))resolve(header)});
   socket.once('end',()=>{if(!header)reject(new Error('no response'));});
  });
 }finally{socket.destroy();}
}
test('HTTP dials a vetted literal once and forwards origin-form, browser headers and body but not proxy credentials/hops',async t=>{
 const p=await setup(t);
 const r=await request(p.port,'http://Owned.Fixture.dev:80/path?q=1','owned.fixture.dev','POST',{
  connection:'close, x-local','x-local':'internal','proxy-authorization':'secret','x-forwarded-for':'local',
  'content-type':'text/plain','authorization':'site-only'
 },'hello');
 assert.equal(r.status,200);assert.equal(r.body,'owned fixture');
 assert.deepEqual(p.pins,[{hostname:'owned.fixture.dev',port:80,address:PUB,family:4}]);assert.deepEqual(p.requests,['owned.fixture.dev']);
 const seen=p.seen[0]!;assert.equal(seen.path,'/path?q=1');assert.equal(seen.body,'hello');assert.equal(seen.headers.host,'owned.fixture.dev');
 assert.equal(seen.headers.authorization,'site-only');
 for(const h of ['proxy-authorization','x-local','x-forwarded-for'])assert.equal(seen.headers[h],undefined,h);
 assert.equal(r.headers['x-internal'],undefined);assert.deepEqual(r.headers['set-cookie'],['a=1','b=2']);
});
test('CONNECT allows only approved HTTPS authority on 443',async t=>{
 const p=await setup(t);
 assert.match(await tunnel(p.port,'owned.fixture.dev:443'),/^HTTP\/1\.1 200 /);
 assert.match(await tunnel(p.port,'owned.fixture.dev:444'),/^HTTP\/1\.1 403 /);
 assert.match(await tunnel(p.port,'owned.fixture.dev:443','other.fixture.dev:443'),/^HTTP\/1\.1 403 /);
 assert.match(await tunnel(p.port,'owned.fixture.dev'),/^HTTP\/1\.1 403 /);
 assert.deepEqual(p.pins,[{hostname:'owned.fixture.dev',port:443,address:PUB,family:4}]);
});
test('bad scheme, noncanonical authority, conflicting Host or non-browser methods do not dial',async t=>{
 const p=await setup(t);
 for(const [url,host,method] of [
 ['https://good.fixture.dev/','good.fixture.dev','GET'],['http://good.fixture.dev:443/','good.fixture.dev:443','GET'],
 ['/relative','good.fixture.dev','GET'],['http://good.fixture.dev/','wrong.fixture.dev','GET'],['http://a@good.fixture.dev/','good.fixture.dev','GET'],
 ['http://0x08080808/','8.8.8.8','GET'],['http://good.fixture.dev/a#fragment','good.fixture.dev','GET'],
 ['http://good.fixture.dev/','good.fixture.dev','TRACE']
 ] as const)assert.equal((await request(p.port,url,host,method)).status,403,url);
 assert.deepEqual(p.pins,[]);assert.deepEqual(p.requests,[]);
});
test('denies mixed DNS, host public aliases, and mapped address without opening a connection',async t=>{
 const p=await setup(t,async n=>n.startsWith('mixed.')?[...(await DNS(n)),{address:'10.2.3.4',family:4}]:[{address:'1.1.1.1',family:4}]);
 for(const n of ['mixed.fixture.dev','alias.fixture.dev','[::ffff:169.254.1.5]']){
   assert.equal((await request(p.port,'http://'+n+'/',n)).status,403);
   assert.match(await tunnel(p.port,n+':443'),/^HTTP\/1\.1 403 /);
 }
 assert.deepEqual(p.pins,[]);
});
test('rechecks redirect target and every subsequent request, without following redirects in the proxy',async t=>{
 let visited=0;
 const p=await setup(t,async n=>{
  if(n==='owned.fixture.dev' && ++visited===1)return DNS(n);
  return [{address:'192.168.1.7',family:4}];
 });
 const redir=await request(p.port,'http://owned.fixture.dev/start','owned.fixture.dev');
 assert.equal(redir.status,302);assert.deepEqual(p.requests,['owned.fixture.dev']);
 assert.equal((await request(p.port,redir.headers.location!,'next.fixture.dev')).status,403);
 assert.equal((await request(p.port,'http://owned.fixture.dev/image','owned.fixture.dev')).status,403);
 assert.equal(p.pins.length,1);assert.deepEqual(p.requests,['owned.fixture.dev','next.fixture.dev','owned.fixture.dev']);
});
test('custom public IPv4 and IPv6 CIDRs deny every candidate before literal HTTP or CONNECT dial',async t=>{
 const p=await setup(t,async n=>n==='mixed.fixture.dev'
   ? [...await DNS(n),{address:'2606:4700:4700:0:0:0:0:1111',family:6}]
   : DNS(n),'127.0.0.1',['142.250.0.0/15','2606:4700:4700::/48']);
 for(const hostname of ['142.251.255.254','[2606:4700:4700::1111]','mixed.fixture.dev']){
   assert.equal((await request(p.port,'http://'+hostname+'/',hostname)).status,403);
   assert.match(await tunnel(p.port,hostname+':443'),/^HTTP\/1\.1 403 /);
 }
 assert.deepEqual(p.pins,[]);assert.deepEqual(p.requests,['mixed.fixture.dev','mixed.fixture.dev']);
 assert.equal((await request(p.port,'http://owned.fixture.dev/','owned.fixture.dev')).status,200);
 assert.equal(p.pins.length,1);
});
test('wrong source closed before resolution, oversized cleartext upload denied before dial',async t=>{
 const forbidden=await setup(t,DNS,'127.0.0.2');
 await assert.rejects(request(forbidden.port,'http://owned.fixture.dev/','owned.fixture.dev'));
 assert.deepEqual(forbidden.requests,[]);
 const p=await setup(t);
 assert.equal((await request(p.port,'http://owned.fixture.dev/','owned.fixture.dev','POST',{'content-length':'999999999'})).status,413);
 assert.deepEqual(p.pins,[]);
});
test('configuration requires explicit internal endpoints and known public host IPs',()=>{
 const env={JB_EGRESS_BIND:'10.15.1.1',JB_EGRESS_PORT:'3128',JB_EGRESS_WORKER_IP:'10.15.1.2',JB_EGRESS_DENY_IPS:PUB,JB_EGRESS_DNS:'1.1.1.1'};
 assert.deepEqual(readEgressConfig(env),{bind:'10.15.1.1',port:3128,workerIp:'10.15.1.2',deniedHostIps:[PUB],dnsServers:['1.1.1.1']});
 for(const [k,v] of [['JB_EGRESS_BIND','0.0.0.0'],['JB_EGRESS_BIND',PUB],['JB_EGRESS_WORKER_IP','::'],['JB_EGRESS_DENY_IPS',''],['JB_EGRESS_DENY_IPS','not.ip'],['JB_EGRESS_PORT','0'],['JB_EGRESS_DNS',''],['JB_EGRESS_DNS','127.0.0.1'],['JB_EGRESS_DNS',PUB]]){
   assert.throws(()=>readEgressConfig({...env,[k!]:v}));
 }
});
test('only the exact dedicated veth pair is valid in the listener and peer roles',()=>{
 const env={JB_EGRESS_BIND:'198.18.235.1',JB_EGRESS_WORKER_IP:'198.18.235.2',JB_EGRESS_PORT:'18080',JB_EGRESS_DENY_IPS:PUB,JB_EGRESS_DNS:'9.9.9.9'};
 const config=readEgressConfig(env);
 assert.equal(config.bind,'198.18.235.1');assert.equal(config.workerIp,'198.18.235.2');
 assert.doesNotThrow(()=>createEgressProxy(config));
 for(const [bind,worker] of [['198.18.235.2','198.18.235.1'],['198.18.235.1','127.0.0.1'],
  ['127.0.0.1','198.18.235.2'],['198.18.235.3','198.18.235.2'],['198.18.235.1','198.19.235.2']]){
   assert.throws(()=>readEgressConfig({...env,JB_EGRESS_BIND:bind,JB_EGRESS_WORKER_IP:worker}),/Egress denied/);
 }
 assert.throws(()=>createEgressProxy({...config,bind:'127.0.0.1'}),/Egress denied/);
});
test('dedicated veth endpoints are never approved as upstream destinations',async t=>{
 const p=await setup(t,async()=>[{address:PUB,family:4},{address:'198.18.235.2',family:4}]);
 for(const hostname of ['198.18.235.1','198.18.235.2','mixed.fixture.dev']){
   assert.equal((await request(p.port,'http://'+hostname+'/',hostname)).status,403);
   assert.match(await tunnel(p.port,hostname+':443'),/^HTTP\/1\.1 403 /);
 }
 assert.deepEqual(p.pins,[]);
});
test('rejects malformed custom network configuration or a DNS resolver inside a denied network',()=>{
 const env={JB_EGRESS_BIND:'10.15.1.1',JB_EGRESS_PORT:'3128',JB_EGRESS_WORKER_IP:'10.15.1.2',JB_EGRESS_DENY_IPS:PUB,JB_EGRESS_DNS:'1.1.1.1'};
 for(const value of [' ','93.184.215.1/24','2606:4700:4700::1/48','95.0.0.0/33','2606:4700::/129','100.0.0.0/08',
  '2606:4700::/32,','2606:4700::/','2606:4700::','fe80::%3/64','1.1.0.0/16','0.0.0.0/0']) {
   assert.throws(()=>readEgressConfig({...env,JB_EGRESS_DENY_CIDRS:value}),/Egress denied/,value);
 }
 const config=readEgressConfig({...env,JB_EGRESS_DENY_CIDRS:'93.184.215.0/24,2606:4700::/32'});
 assert.deepEqual(config.deniedCidrs,['93.184.215.0/24','2606:4700::/32']);
});
test('does not start forwarding a response larger than the transfer budget',async t=>{
 const p=await setup(t);
 const r=await request(p.port,'http://owned.fixture.dev/oversized','owned.fixture.dev');
 assert.equal(r.status,502);assert.equal(r.body,'');
});
test('approved tunnel relays opaque bytes sent with CONNECT and the return stream without rewriting either',async t=>{
 const payload=Buffer.from([0x16,0,0xff,0x83,0x00]);
 const returned=Buffer.from([0x17,0x00,0x91,0xff]);
 let captured=Buffer.alloc(0);
 const opaque=net.createServer(socket=>socket.on('data',part=>{
   captured=Buffer.concat([captured,part]);
   if(captured.length===payload.length)socket.end(returned);
 }));
 const fixturePort=await listen(t,opaque);
 const proxy=createEgressProxy({workerIp:'127.0.0.1',deniedHostIps:['1.1.1.1']},{
   resolveAll:DNS,dial:()=>net.connect(fixturePort,'127.0.0.1')
 });
 const port=await listen(t,proxy);
 const client=net.connect(port,'127.0.0.1');
 try {
   await once(client,'connect');
   client.setTimeout(2500,()=>client.destroy(new Error('tunnel timeout')));
   client.write(Buffer.concat([Buffer.from('CONNECT owned.fixture.dev:443 HTTP/1.1\r\nHost: owned.fixture.dev:443\r\n\r\n'),payload]));
   const chunks:Buffer[]=[];
   for await(const chunk of client)chunks.push(Buffer.from(chunk));
   const result=Buffer.concat(chunks),cut=result.indexOf('\r\n\r\n');
   assert.notEqual(cut,-1);
   assert.match(result.subarray(0,cut).toString(),/^HTTP\/1\.1 200 /);
   assert.deepEqual(result.subarray(cut+4),returned);
   assert.deepEqual(captured,payload);
 } finally {client.destroy();}
});
test('production transport passes the exact approved literal to the kernel connector, not the DNS name',async t=>{
 const owned=http.createServer((_req,res)=>res.end('literal sink'));
 const fixturePort=await listen(t,owned);
 const proxy=createEgressProxy({workerIp:'127.0.0.1',deniedHostIps:['1.1.1.1']},{resolveAll:DNS});
 const port=await listen(t,proxy);
 const actualConnect=net.connect.bind(net);
 const calls:Array<{host:unknown,port:unknown,family:unknown}>=[];
 // Intercept only at the OS socket boundary. Both aliases fail closed; the
 // fixture destination is fixed and the public address never leaves the PC.
 const trap=(options:net.TcpNetConnectOpts)=>{
   if(options.host==='127.0.0.1' && options.port===port)return actualConnect(options);
   calls.push({host:options.host,port:options.port,family:options.family});
   return actualConnect({host:'127.0.0.1',port:fixturePort});
 };
 t.mock.method(net,'connect',trap);t.mock.method(net,'createConnection',trap);
 const response=await request(port,'http://owned.fixture.dev/pin','owned.fixture.dev');
 assert.equal(response.body,'literal sink');
 assert.deepEqual(calls,[{host:PUB,port:80,family:4}]);
});
test('real entrypoint binds to the configured private IPv4 endpoint and serves only egress',async t=>{
 const free=net.createServer();free.listen(0,'127.0.0.1');await once(free,'listening');
 const port=(free.address() as net.AddressInfo).port;
 await new Promise<void>(r=>free.close(()=>r()));
 const entry=fileURLToPath(new URL('../apps/egress/src/proxy.ts',import.meta.url));
 const child=spawn(process.execPath,[entry],{stdio:'ignore',windowsHide:true,env:{...process.env,
   JB_EGRESS_BIND:'127.0.0.1',JB_EGRESS_PORT:String(port),JB_EGRESS_WORKER_IP:'127.0.0.1',
   JB_EGRESS_DNS:'1.1.1.1',JB_EGRESS_DENY_IPS:PUB}});
 const exited=new Promise(resolve=>child.once('exit',resolve));
 t.after(async()=>{if(child.exitCode===null)child.kill();await exited;});
 let status=0;
 for(let i=0;i<60 && child.exitCode===null;i++){
   try{status=(await request(port,'/not-an-api','owned.fixture.dev')).status;break;}
   catch{await delay(40);}
 }
 assert.equal(status,403);
});
