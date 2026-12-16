import Fastify from 'fastify';
import {readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {clearOwnerCookie,LoginLimiter,OwnerSessions,ownerVerifier,setOwnerCookie,type Owner} from './auth.js';
import {mountChannels} from './channels.js';
import {WorkerClient,type WorkerTransport} from './worker-client.js';
import {mountAssets} from './assets.js';

interface GatewayOptions{origin:string;ownerHash:string;worker:WorkerTransport;assets?:string;disableAssets?:boolean}
export async function makeGateway(options:GatewayOptions){
 const configured=new URL(options.origin);
 if(configured.protocol!=='https:' || configured.origin!==options.origin)throw new Error('JB_ORIGIN must be an exact HTTPS origin');
 const app=Fastify({logger:false,bodyLimit:4096,requestTimeout:15_000,trustProxy:'loopback'});
 const limiter=new LoginLimiter(),verify=ownerVerifier(options.ownerHash);
 let expire:(owner:Owner)=>void=()=>{};
 const owners=new OwnerSessions(owner=>expire(owner));
 const channels=mountChannels(app.server,options.origin,owners,options.worker);expire=channels.expire;
 app.addHook('onRequest',async(_req,reply)=>{
  reply.header('Cache-Control','no-store');
  reply.header('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; font-src 'self'; connect-src 'self' wss://"+configured.host+"; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'");
  reply.header('X-Content-Type-Options','nosniff');
  reply.header('X-Frame-Options','DENY');
  reply.header('Referrer-Policy','no-referrer');
  reply.header('Permissions-Policy','camera=(), microphone=(), geolocation=(), clipboard-read=(self), clipboard-write=(self)');
 });
 app.setErrorHandler((error,_req,reply)=>{
  const code=Number((error as {statusCode?:number}).statusCode);
  return reply.code(code>=400&&code<500?code:500).send({error:'request_failed'});
 });
 app.get('/healthz',async(_req,reply)=>{
  const ready=options.worker.isConnected?.()??true;return reply.code(ready?200:503).send({status:ready?'ok':'worker_unavailable'});
 });
 app.get('/api/session',async req=>({authenticated:!!owners.get(req.headers.cookie)}));
 app.post('/api/login',async(req,reply)=>{
  if(req.headers.origin!==options.origin)return reply.code(403).send({error:'forbidden'});
  const body=req.body as {password?:unknown}|null;
  if(!body||Object.keys(body).length!==1||typeof body.password!=='string'||Buffer.byteLength(body.password)>256)
   return reply.code(400).send({error:'invalid_request'});
  if(!limiter.allow(req.ip))return reply.code(429).header('Retry-After','60').send({error:'retry_later'});
  let accepted=false;
  try{accepted=await verify(body.password);}finally{limiter.finish(req.ip,accepted);}
  if(!accepted)return reply.code(401).send({error:'invalid_credentials'});
  return reply.header('Set-Cookie',setOwnerCookie(owners.issue())).send({authenticated:true});
 });
 app.post('/api/logout',async(req,reply)=>{
  if(req.headers.origin!==options.origin)return reply.code(403).send({error:'forbidden'});
  if(owners.get(req.headers.cookie)) owners.revoke();
  return reply.header('Set-Cookie',clearOwnerCookie).code(204).send();
 });
 if(!options.disableAssets){
  const root=resolve(options.assets??'dist/web');
  await mountAssets(app,root);
 }
 app.addHook('preClose',async()=>{owners.revoke();channels.close();});
 return app;
}
async function main(){
 const {JB_ORIGIN,JB_WORKER_SOCKET,JB_OWNER_HASH_FILE,CREDENTIALS_DIRECTORY,JB_LISTEN_HOST,JB_PORT,JB_ASSETS}=process.env;
 const hashFile=JB_OWNER_HASH_FILE??(CREDENTIALS_DIRECTORY?join(CREDENTIALS_DIRECTORY,'owner.hash'):undefined);
 const host=JB_LISTEN_HOST??'127.0.0.1',port=Number(JB_PORT??'18479');
 if(!JB_ORIGIN||!hashFile||!JB_WORKER_SOCKET||!['127.0.0.1','::1'].includes(host)||!Number.isInteger(port)||port<1024||port>65535){
  throw new Error('Missing secure gateway configuration');
 }
 const ownerHash=await readFile(hashFile,'utf8');
 const worker=new WorkerClient(JB_WORKER_SOCKET);
 const app=await makeGateway({origin:JB_ORIGIN,ownerHash,worker,assets:JB_ASSETS});
 await app.listen({host,port});
 process.on('SIGTERM',()=>{void app.close();});
 process.on('SIGINT',()=>{void app.close();});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 main().catch(()=>{process.stderr.write('Jarvis Browser gateway failed to start\n');process.exitCode=1;});
}
