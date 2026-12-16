import {spawn,type ChildProcessByStdio} from 'node:child_process';
import type {Readable,Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';

export type ZoomAction='in'|'out'|'reset';
type Proc=ChildProcessByStdio<Writable,Readable,null>;
export type SpawnHelper=()=>Proc;
const spawnX11:SpawnHelper=()=>{
 if(process.platform!=='linux'||!/^:\d+(?:\.\d+)?$/.test(process.env.DISPLAY??'')||!process.env.XAUTHORITY)throw Error('Private X11 display unavailable');
 const file=fileURLToPath(new URL('./x11-input.py',import.meta.url));
 return spawn('/usr/bin/python3',['-I',file],{env:{DISPLAY:process.env.DISPLAY!,XAUTHORITY:process.env.XAUTHORITY!,LANG:'C.UTF-8'},stdio:['pipe','pipe','ignore']});
};
// Chromium's real page zoom (sharp frames, per-site levels, page may consume the key first) is reachable only
// through the browser window's own accelerators. One long-lived helper per session; requests are serialized.
export class X11Zoom{
 private p:Proc|null=null;private ready:Promise<void>|null=null;private waiting:((line:string)=>void)|null=null;
 private queue:Promise<unknown>=Promise.resolve();
 constructor(private spawnHelper:SpawnHelper=spawnX11){}
 private start(){
  if(this.ready)return this.ready;
  const ready=new Promise<void>((resolve,reject)=>{
   let p:Proc;try{p=this.spawnHelper();}catch(e){reject(e);return;}
   this.p=p;let buf='';
   // A helper that never reports ready must not hold the session's command queue.
   const startup=setTimeout(()=>p.kill(),3000);
   const gone=()=>{clearTimeout(startup);if(this.p===p){this.p=null;this.ready=null;}const w=this.waiting;this.waiting=null;w?.('error');reject(Error('X11 helper stopped'));};
   p.once('error',gone);p.once('close',gone);p.stdin.on('error',()=>{});
   p.stdout.on('data',(b:Buffer)=>{
    buf+=b.toString('utf8');if(buf.length>256){p.kill();return;}
    let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);
     if(line==='ready'){clearTimeout(startup);resolve();}else{const w=this.waiting;this.waiting=null;w?.(line);}}
   });
  });
  this.ready=ready;void ready.catch(()=>{});return ready;
 }
 zoom(action:ZoomAction,x:number,y:number):Promise<boolean>{return this.request(action,x,y);}
 // Closes Chromium's native context menu (open only when a page stopped the event without cancelling it).
 escape():Promise<boolean>{return this.request('escape',0,0);}
 private request(action:ZoomAction|'escape',x:number,y:number):Promise<boolean>{
  const job=this.queue.then(async()=>{
   if(!['in','out','reset','escape'].includes(action)||![x,y].every(v=>Number.isInteger(v)&&v>=0&&v<=16383))return false;
   await this.start();const p=this.p;if(!p)return false;
   return new Promise<boolean>(resolve=>{
    // A reply that misses its deadline would answer the next request: restart the helper instead.
    const timer=setTimeout(()=>{if(this.waiting===done){this.waiting=null;this.close();}resolve(false);},1500);
    const done=(line:string)=>{clearTimeout(timer);resolve(line==='ok');};
    this.waiting=done;p.stdin.write(action+' '+x+' '+y+'\n');
   });
  });
  const settled=job.catch(()=>false);this.queue=settled;return settled;
 }
 close(){const p=this.p;this.p=null;this.ready=null;if(p&&p.exitCode===null&&p.signalCode===null)p.kill();}
}
