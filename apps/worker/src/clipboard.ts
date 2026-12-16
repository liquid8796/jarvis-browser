import {spawn,type ChildProcessByStdio} from 'node:child_process';
import type {Readable,Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {StringDecoder} from 'node:string_decoder';
export function validateClip(s:unknown):asserts s is string{
 if(typeof s!=='string'||Buffer.byteLength(s,'utf8')>65536)throw Error('Clipboard text exceeds 64 KiB');
}
type Gesture=()=>Promise<void>;
type Bridge=(op:'copy'|'paste',text:string,gesture:Gesture,signal?:AbortSignal)=>Promise<string|null|undefined>;
// One helper, one private X selection, one user gesture. No shell, no output logging.
const x11:Bridge=async (op,text,gesture,signal)=>{
 if(signal?.aborted)throw Error('Clipboard focus changed');
 if(process.platform!=='linux'||!/^:\d+(?:\.\d+)?$/.test(process.env.DISPLAY??'')||!process.env.XAUTHORITY)
  throw Error('Private X11 display unavailable');
 const file=fileURLToPath(new URL('./x11-clipboard.py',import.meta.url));
 const p=spawn('/usr/bin/python3',['-I',file,op],{env:{DISPLAY:process.env.DISPLAY!,XAUTHORITY:process.env.XAUTHORITY!,LANG:'C.UTF-8'},stdio:['pipe','pipe','ignore']});
 return runClipboardHelper(p,op,text,gesture,signal);
};
// Terminal success requires both the guarded gesture and helper exit, under the same deadline.
// A paste owner keeps serving Chromium's selection queries until the gesture is complete.
export function runClipboardHelper(p:ChildProcessByStdio<Writable,Readable,null>,op:'copy'|'paste',text:string,gesture:Gesture,signal?:AbortSignal):Promise<string|null|undefined>{
 return new Promise((resolve,reject)=>{
  const decoder=new StringDecoder('utf8');let buf='',started=false,gestureDone=false,closed=false,failed=false,settled=false;
  let exitCode:number|null=null, hard:ReturnType<typeof setTimeout>|undefined;
  let reply:{v?:string|null}|null=null;
  const cancel=()=>fail();const timer=setTimeout(cancel,2500);
  signal?.addEventListener('abort',cancel,{once:true});
  function settle(){
   if(settled||!closed||(!failed&&exitCode===0&&reply&&!gestureDone))return;
   settled=true;clearTimeout(timer);clearTimeout(hard);signal?.removeEventListener('abort',cancel);
   if(!failed&&exitCode===0&&reply&&gestureDone)resolve(reply.v);else reject(Error('Clipboard unavailable on this page'));
  }
  function fail(){
   if(failed||settled)return;failed=true;
   if(!closed&&p.pid!==undefined){p.kill('SIGTERM');hard=setTimeout(()=>{if(!closed)p.kill('SIGKILL');},500);hard.unref();}
   settle();
  }
  function received(v?:string|null){if(reply){fail();return;}reply={v};settle();}
  p.once('error',fail);p.stdin.on('error',fail);p.once('close',code=>{closed=true;exitCode=code;settle();});
  p.stdout.on('data',(b:Buffer)=>{
    if(failed||settled)return;buf+=decoder.write(b);if(buf.length>100000){fail();return;}
    let i;while((i=buf.indexOf('\n'))>=0){const s=buf.slice(0,i);buf=buf.slice(i+1);
     if(s==='ready'&&!started){started=true;void Promise.resolve().then(gesture).then(()=>{
      if(failed||settled)return;gestureDone=true;
      if(op==='paste')p.stdin.write('gesture-done\n');else settle();
     }).catch(fail);}
     else if(started&&s==='none'&&op==='copy'){received(null);}
     else if(gestureDone&&s==='done'&&op==='paste'){received();}
     else if(started&&s.startsWith('text:')&&op==='copy'){
      try {const out=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(s.slice(5),'base64'));validateClip(out);received(out);}catch{fail();}
     }else{fail();return;}
    }
  });
  if(signal?.aborted)fail();else p.stdin.write(Buffer.from(text,'utf8').toString('base64')+'\n');
 });
}
export class ClipboardBroker{
 private done:(()=>void)|null=null;private idle:Promise<void>=Promise.resolve();constructor(private bridge:Bridge=x11){}
 waitForIdle(){return this.idle;}
 private lock(signal?:AbortSignal){if(this.done||signal?.aborted)throw Error('Clipboard busy');this.idle=new Promise<void>(r=>{this.done=r;});}
 private unlock(){this.done?.();this.done=null;}
 async copy(gesture:Gesture,signal?:AbortSignal){this.lock(signal);
  try{const s=await this.bridge('copy','',gesture,signal);if(signal?.aborted)throw Error('Clipboard focus changed');if(s==null)return null;validateClip(s);return s;}finally{this.unlock();}}
 async paste(s:string,gesture:Gesture,signal?:AbortSignal){validateClip(s);this.lock(signal);
  try{await this.bridge('paste',s,gesture,signal);if(signal?.aborted)throw Error('Clipboard focus changed');}finally{this.unlock();}}
}
