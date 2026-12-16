import {createServer,createConnection,type Socket} from 'node:net';
import {chmod,lstat,unlink} from 'node:fs/promises';
import {isAbsolute,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {once} from 'node:events';
import {prepareProfiles} from './profiles.js';
import {launchSession} from './chromium.js';
import {WorkerOwner} from './owner.js';
import {LineReader,type Packet} from './wire.js';
import {IMAGE_IPC_LIMIT} from '../../../packages/protocol/src/index.js';

// Overload must shed input, never sever IPC: IPC loss is terminal and destroys the owner's profile.
const MAX_BACKLOG=64*1024*1024,SHED_BACKLOG=4*1024*1024,MAX_PENDING=1024;
const motion=(m:Packet)=>m.kind==='wheel'||m.kind==='pointer'&&m.action==='move';
const control=(m:Packet)=>['attach','detach','end','dialog.reply'].includes(m.kind);

async function staleSocket(file:string){
 let stat;try{stat=await lstat(file);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e;}
 if(!stat.isSocket()||stat.uid!==process.getuid!())throw Error('Unsafe socket path');
 const probe=createConnection(file);
 try{await once(probe,'connect');throw Error('Worker already active');}
 catch(e){if((e as NodeJS.ErrnoException).code!=='ECONNREFUSED')throw e;}
 finally{probe.destroy();}
 await unlink(file);
}
export async function serve(){
 if(process.platform!=='linux'||!process.getuid||process.getuid()===0)throw Error('Non-root Linux service required');
 const file=process.env.JB_WORKER_SOCKET||'/run/jarvis-browser-worker/worker.sock';
 const base=process.env.JB_PROFILE_ROOT||'/run/jarvis-browser-worker/profiles';const proxy=process.env.JB_BROWSER_PROXY;
 if(!isAbsolute(file)||!isAbsolute(base)||!proxy||!/^:\d+(?:\.\d+)?$/.test(process.env.DISPLAY||'')||!process.env.XAUTHORITY)throw Error('Private worker environment required');
 const endpoint=new URL(proxy);if(endpoint.protocol!=='http:'||!/^198\.(?:18|19)\.|^10\.|^172\.(?:1[6-9]|2\d|3[01])\.|^192\.168\./.test(endpoint.hostname))throw Error('Private namespace egress address required');
 const dir=await lstat(dirname(file)),auth=await lstat(process.env.XAUTHORITY);
 if(!dir.isDirectory()||dir.uid!==process.getuid()||(dir.mode&0o022)||!auth.isFile()||auth.uid!==process.getuid()||(auth.mode&0o077))throw Error('Unsafe worker directory or Xauthority');
 process.umask(0o007);await staleSocket(file);
 let peer:Socket|null=null,ready=false;
 const output=(p:Packet)=>{if(!peer||peer.destroyed)return;const queued=peer.writableLength;
   if(queued>MAX_BACKLOG){peer.destroy();return;}
   if(queued>0&&p.kind==='frame')return;
   if(queued>SHED_BACKLOG&&(p.kind==='ack'||p.kind==='notice'))return;
   peer.write(JSON.stringify(p)+'\n');
 };
 const canFrame=()=>!!peer&&!peer.destroyed&&peer.writableLength===0;
 const owner=new WorkerOwner(()=>{const forPeer=peer;return launchSession({profileRoot:base,proxy,executablePath:process.env.JB_CHROMIUM_PATH},p=>{if(peer===forPeer)output(p);},()=>peer===forPeer&&canFrame());},output);
 const server=createServer(sock=>{
  if(!ready||peer){sock.destroy();return;}peer=sock;let pending=0;
  const opened=owner.open(sock);void opened.catch(()=>sock.destroy());sock.on('error',()=>{});
  const reject=(m:Packet)=>{
   if(peer===sock&&!sock.destroyed&&!motion(m))output({kind:'error',generation:Number.isSafeInteger(m.generation)?m.generation:0,...(Number.isSafeInteger(m.seq)?{seq:m.seq}:{}),message:'Action unavailable or no longer current.'});
  };
  const parser=new LineReader(m=>{
   if(pending>=MAX_PENDING&&!control(m)){reject(m);return;}
   pending++;
   void opened.then(()=>owner.receive(sock,m)).catch(()=>reject(m)).finally(()=>{pending--;});
  },IMAGE_IPC_LIMIT);
  sock.on('data',(b:Buffer)=>{try{if(!sock.destroyed)parser.push(b);}catch{sock.destroy();}});
  sock.once('close',()=>{if(peer===sock)peer=null;void owner.lost(sock).catch(()=>{process.exitCode=1;void shutdown();});});
 });
 let closing=false;const shutdown=async()=>{if(closing)return;closing=true;ready=false;const done=new Promise<void>(r=>server.close(()=>r()));
  const s=peer;peer=null;if(s){s.destroy();await owner.lost(s);}await done;};
 server.listen(file);await once(server,'listening');
 try{await chmod(file,0o660);await prepareProfiles(base);ready=true;}
 catch(e){await shutdown();throw e;}
 for(const sig of ['SIGINT','SIGTERM'] as const)process.once(sig,()=>{void shutdown().catch(()=>{process.exitCode=1;});});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)void serve().catch(()=>{process.stderr.write('Private browser worker startup failed.\n');process.exitCode=1;});

