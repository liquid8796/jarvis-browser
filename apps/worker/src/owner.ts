import {parseControl,parseWorkerImage} from '../../../packages/protocol/src/index.js';
import {validAttach,type Packet} from './wire.js';
interface Browser {
 dead:boolean; attach(gen:number):Promise<void>;detach():Promise<void>;close():Promise<void>;command(p:Packet):Promise<void>;
}
// Only queued, not-yet-started motion is merged: ordering against clicks/keys is preserved.
function motionKey(m:Packet){
 const mods=Number.isInteger(m.modifiers)?m.modifiers:0;
 if(m.kind==='pointer'&&m.action==='move')return ['move',m.generation,m.tabId,m.viewportSeq,m.buttons,mods].join(':');
 // Ctrl+wheel (zoom) never merges into plain scrolling.
 if(m.kind==='wheel')return ['wheel',m.generation,m.tabId,m.viewportSeq,mods].join(':');
 return null;
}
const clampDelta=(v:number)=>Math.max(-10_000,Math.min(10_000,v));
function merge(queued:Packet,next:Packet):Packet{
 if(next.kind!=='wheel')return next;
 const sum=(a:unknown,b:unknown)=>clampDelta((Number.isFinite(a)?a as number:0)+(Number.isFinite(b)?b as number:0));
 return {...next,deltaX:sum(queued.deltaX,next.deltaX),deltaY:sum(queued.deltaY,next.deltaY)};
}
const parseInput=(m:Packet):Packet=>m.kind==='clipboard.image'?parseWorkerImage(m):parseControl(m);
// All profile creation/destruction crosses the same barrier. Transport loss is terminal;
// a client-side detach is not. No resurrection across a new Unix connection.
export class WorkerOwner{
 private peer:object|null=null;private revoked=new WeakSet<object>();private chain=Promise.resolve();
 private browser:Browser|null=null;private sid='';private gen=0;private seq=0;private active=false;
 private clock:ReturnType<typeof setTimeout>|undefined;private reap:Promise<void>=Promise.resolve();
 private motion:{key:string;m:Packet}|null=null;
 constructor(private factory:()=>Promise<Browser>,private send:(p:Packet)=>void,private idle=30*60_000){}
 private serial<T>(cb:()=>Promise<T>){const p=this.chain.then(cb);this.chain=p.then(()=>{},()=>{});return p;}
 private drop(){
  clearTimeout(this.clock);this.active=false;const b=this.browser;this.browser=null;this.sid='';this.gen=0;this.seq=0;
  if(b){this.reap=this.reap.then(()=>b.close());void this.reap.catch(()=>{});}
  return this.reap;
 }
 private touch(){clearTimeout(this.clock);const b=this.browser;if(!b)return;this.clock=setTimeout(()=>{
  if(this.browser===b){const gen=this.gen;this.send({kind:'error',generation:gen,message:'Browser session expired.'});void this.drop();}
 },this.idle);this.clock.unref();}
 open(peer:object){return this.serial(async()=>{if(this.revoked.has(peer))throw Error('Closed IPC');
  if(this.peer&&this.peer!==peer)throw Error('Worker IPC already connected');
  await this.reap;this.peer=peer;});}
 lost(peer:object){this.revoked.add(peer);const ended=this.peer===peer?this.drop():Promise.resolve();
  return this.serial(async()=>{await ended;if(this.peer===peer){await this.drop();this.peer=null;}});
 }
 receive(peer:object,m:Packet){
  const current=()=>!this.revoked.has(peer)&&this.peer===peer;
  if(this.revoked.has(peer))return Promise.reject(Error('Closed IPC'));
  // A blocking JS modal must never prevent the authenticated controller from dismissing it.
  if(current()&&this.active&&this.browser&&m.kind==='dialog.reply'&&m.generation===this.gen&&m.seq>this.seq){
   try{parseControl(m);}catch{return Promise.reject(Error('Invalid dialog response'));}
   this.seq=m.seq;this.touch();const b=this.browser;return b.command(m).then(()=>{if(current()&&this.browser===b&&m.generation===this.gen)this.send({kind:'ack',generation:this.gen,seq:m.seq});});
  }
  if(current()&&m.sessionId===this.sid&&m.generation===this.gen&&m.kind==='end'){
   const done=this.drop();return this.serial(async()=>{await done;if(current())this.send({kind:'ended',sessionId:m.sessionId,generation:m.generation});});
  }
  if(current()&&m.sessionId===this.sid&&m.generation===this.gen&&m.kind==='detach'&&this.browser){
   this.active=false;this.touch();const wait=this.browser.detach();return this.serial(()=>wait);
  }
  const key=motionKey(m);
  if(key&&this.motion?.key===key&&current()){this.motion.m=merge(this.motion.m,m);return Promise.resolve();}
  if(!key){this.motion=null;return this.serial(()=>this.handle(m,current));}
  const slot={key,m};this.motion=slot;
  return this.serial(()=>{if(this.motion===slot)this.motion=null;return this.handle(slot.m,current);});
 }
 private async handle(m:Packet,current:()=>boolean){
   if(!current())throw Error('Closed IPC');
   if(validAttach(m)){
    if(this.sid===m.sessionId&&m.generation<=this.gen)throw Error('Stale attach');
    if(this.sid!==m.sessionId||this.browser?.dead)await this.drop();
    if(!this.browser){await this.reap;const b=await this.factory();this.browser=b;}
    if(!current()){await this.drop();throw Error('Closed IPC');}
    this.sid=m.sessionId;this.gen=m.generation;this.seq=0;this.active=true;
    try{await this.browser.attach(this.gen);this.touch();}catch(e){await this.drop();throw e;}
    return;
   }
   if(!this.browser||m.generation!==this.gen)throw Error('Stale session');
   if(m.kind==='end'||m.kind==='detach'){if(m.sessionId!==this.sid)throw Error('Stale session');
    if(m.kind==='end'){await this.drop();if(current())this.send({kind:'ended',sessionId:m.sessionId,generation:m.generation});}else{this.active=false;this.touch();await this.browser.detach();}return;}
   if(!this.active||this.browser.dead||!Number.isSafeInteger(m.seq)||m.seq<=this.seq)throw Error('Stale control');
   const msg=parseInput(m);const b=this.browser;this.seq=m.seq;this.touch();await b.command(msg);
   if(current()&&this.browser===b&&this.active&&m.generation===this.gen)this.send({kind:'ack',generation:this.gen,seq:m.seq});
 }
}

