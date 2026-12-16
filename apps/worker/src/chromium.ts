import {chromium,type BrowserContext,type Page,type Frame,type CDPSession,type Dialog,type Request} from 'playwright';
import {mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {newProfile} from './profiles.js';
import {safeVisible,manualUrl} from './tabs.js';
import {ManualInput,matchesFocus,browserShortcut,shortcutCode,toCdpModifiers} from './input.js';
import {LatestFrame,startCast,MAX_FPS} from './screencast.js';
import {ClipboardBroker} from './clipboard.js';
import {PageHelper,cleanMenu,type HelperEvent,type HelperMethod} from './page-helper.js';
import {X11Zoom,type ZoomAction} from './x11-input.js';
import type {Packet} from './wire.js';

export type WorkerOptions={profileRoot:string;proxy:string;executablePath?:string;headless?:boolean};
interface Tab {id:string;page:Page;cdp:CDPSession;input:ManualInput;helper:PageHelper;url:string;title:string;
 loading:boolean;error:string|null;canBack:boolean;canForward:boolean;failedPage:boolean;navigating:boolean;request?:Request;retryUrl?:string;
 zoom:number;zoomAcc:number;cursor:string;menuPending?:string;menuSince?:number;remote:Map<Frame,PageHelper>;}
const inputs=new Set(['pointer','wheel','key','text','composition','clipboard.copy','clipboard.cut','clipboard.paste','clipboard.image']);
// Shortcuts whose browser action is part of the owner's UI (find bar, printing) rather than the remote tab.
const uiShortcuts=new Set(['find','find-next','find-prev','print','save']);
// A renderer busy with a heavy page must not stall the single command queue indefinitely.
const INPUT_WAIT=3000,PAGE_WAIT=5000,FRAME_WAIT=1000,CRASH_LOOP=60_000,CLOSED_TABS=16,REMOTE_FRAMES=16;
function bounded<T>(job:Promise<T>,ms:number):Promise<T|undefined>{
 void job.catch(()=>{});let timer:ReturnType<typeof setTimeout>|undefined;
 const wait=new Promise<undefined>(r=>{timer=setTimeout(()=>r(undefined),ms);timer.unref?.();});
 return Promise.race([job,wait]).finally(()=>clearTimeout(timer));
}
const unit=(v:number)=>Math.max(0,Math.min(1,Number.isFinite(v)?v:0));
export class BrowserSession{
 private views=new Map<string,Tab>();private byPage=new Map<Page,Tab>();private active:string|null=null;
 private generation=0;private viewportSeq=0;private width=1280;private height=720;private attached=false;
 private closed=false;private stopping:Promise<void>|null=null;private stopped=false;
 private dialog:{id:string;tab:string;value:Dialog}|null=null;private acknowledged=new Set<string>();
 private stopCast:(()=>Promise<void>)|null=null;private frames:LatestFrame;private clip=new ClipboardBroker();
 private gesture:AbortController|null=null;private crashes=new Map<string,number>();
 private tick:ReturnType<typeof setInterval>;private polling:ReturnType<typeof setInterval>;private pollingNow=false;
 private queue=Promise.resolve(); private lastState='';private stateTimer:ReturnType<typeof setTimeout>|undefined;
 private x11:X11Zoom|null=null;private backgroundUntil=0;private closedTabs:string[]=[];
 constructor(private ctx:BrowserContext,private profile:string,private emit:(p:Packet)=>void,canFrame:()=>boolean){
  this.frames=new LatestFrame(canFrame,f=>this.emit(f));
  this.tick=setInterval(()=>this.frames.flush(),Math.floor(500/MAX_FPS));this.tick.unref();
  this.polling=setInterval(()=>{if(!this.pollingNow&&this.attached&&!this.dialog){
    this.pollingNow=true;const t=this.active?this.views.get(this.active):null;
    void (t?this.refresh(t):Promise.resolve()).finally(()=>{this.pollingNow=false;});
  }},400);this.polling.unref();
  // Ctrl+click and middle click open the new tab behind the current one, as in Chrome.
  this.ctx.on('page',p=>{this.gesture?.abort();this.earlyPage(p);const background=Date.now()<this.backgroundUntil;this.backgroundUntil=0;
   void this.serial(()=>this.register(p,background)).catch(()=>{});});
  this.ctx.on('close',()=>{if(!this.closed){this.stopped=true;if(this.attached)this.emit({kind:'error',generation:this.generation,message:'Chromium stopped. Reconnect to start a new session.'});}});
 }
 get dead(){return this.stopped||this.closed;}
 private serial<T>(fn:()=>Promise<T>):Promise<T>{const cur=this.queue.then(fn);this.queue=cur.then(()=>{},()=>{});return cur;}
 private guarded(fn:()=>Promise<unknown>){void fn().catch(()=>{});}
 private state(force=false){if(this.closed||!this.attached)return;
  const data={kind:'state',generation:this.generation,activeTabId:this.active,tabs:[...this.views.values()].map(({id,url,title,loading,error,canBack,canForward,zoom})=>({id,url,title,loading,error,canBack,canForward,zoom})),viewportSeq:this.viewportSeq,width:this.width,height:this.height,dialog:this.dialog&&this.dialog.tab===this.active?{id:this.dialog.id,type:this.dialog.value.type(),message:this.dialog.value.message().slice(0,2048)}:null};
  const key=JSON.stringify(data);if(force||key!==this.lastState){this.lastState=key;this.emit(data);}
 }
 private soon(){if(!this.stateTimer)this.stateTimer=setTimeout(()=>{this.stateTimer=undefined;this.state();},12);}
 private notice(message:string){if(this.attached&&!this.closed)this.emit({kind:'notice',generation:this.generation,message});}
 private early=new WeakSet<Page>();
 private earlyPage(p:Page){if(this.early.has(p))return;this.early.add(p);
  p.on('filechooser',f=>{this.guarded(()=>f.setFiles([]));const tab=this.byPage.get(p);if(tab){tab.error='File uploads are disabled.';this.soon();}});
  p.on('download',d=>{this.guarded(()=>d.cancel());const t=this.byPage.get(p);if(t){t.error='Downloads are disabled.';this.soon();}});
  p.on('dialog',d=>{
    const tab=this.byPage.get(p);if(!this.attached||!tab||tab.id!==this.active||this.dialog||d.type()==='beforeunload'){this.guarded(()=>d.dismiss());return;}
    this.dialog={id:randomUUID(),tab:tab.id,value:d};this.state(true);
  });
 }
 // Title and history come from the browser's navigation entry: no script runs in the page for them.
 private async refresh(t:Tab){
  if(t.page.isClosed()||this.closed||this.dialog)return;
  try{const nav=await bounded(t.cdp.send('Page.getNavigationHistory'),PAGE_WAIT);
  if(!nav||this.closed||!this.views.has(t.id))return;const entry=nav.entries[nav.currentIndex];
  if(!t.failedPage&&entry)t.title=(entry.title||'').slice(0,256);t.canBack=nav.currentIndex>0;t.canForward=nav.currentIndex<nav.entries.length-1;this.soon();
  }catch{/* tab closed while reading metadata */}
 }
 private helperEvent(t:Tab,e:HelperEvent){
  if(this.closed||!this.views.has(t.id))return;
  // The session is launched at device scale 1, so devicePixelRatio is exactly Chromium's page zoom.
  if(e.kind==='zoom'){const z=Math.round(e.value*100)/100;if(z!==t.zoom){t.zoom=z;t.zoomAcc=0;this.soon();}return;}
  if(e.kind==='cursor')t.cursor=e.value;
  if(!this.attached||this.active!==t.id)return;
  this.emit(e.kind==='cursor'?{kind:'cursor',generation:this.generation,tabId:t.id,cursor:e.value}:{kind:'hover',generation:this.generation,tabId:t.id,url:e.value});
 }
 // A new document starts with a fresh helper, so the old pointer shape and link bubble no longer apply.
 private pointerReset(t:Tab){
  t.cursor='default';if(!this.attached||this.active!==t.id||this.closed)return;
  this.emit({kind:'cursor',generation:this.generation,tabId:t.id,cursor:'default'});
  this.emit({kind:'hover',generation:this.generation,tabId:t.id,url:''});
 }
 private async register(p:Page,background=false):Promise<Tab|undefined>{
  if(this.closed||p.isClosed())return;
  const known=this.byPage.get(p);if(known)return known;
  if(this.views.size>=8){await p.close().catch(()=>{});const t=this.active&&this.views.get(this.active);if(t){t.error='Maximum of 8 tabs.';this.soon();}return;}
  this.earlyPage(p);
  if(!safeVisible(p.url())){await p.close().catch(()=>{});return;}
  const cdp=await this.ctx.newCDPSession(p);const id=randomUUID();
  // Method names here come only from ManualInput's internal whitelist, not from the wire.
  const raw=cdp.send.bind(cdp) as (method:string,params:Record<string,unknown>)=>Promise<unknown>;
  const send=(method:string,params:Record<string,unknown>)=>bounded(raw(method,params),INPUT_WAIT);
  const t:Tab={id,page:p,cdp,input:new ManualInput(send),helper:null as unknown as PageHelper,url:p.url(),title:'',canBack:false,canForward:false,loading:false,error:null,failedPage:false,navigating:false,zoom:1,zoomAcc:0,cursor:'default',remote:new Map()};
  t.helper=new PageHelper(cdp,e=>this.helperEvent(t,e));
  this.views.set(id,t);this.byPage.set(p,t);
  p.on('close',()=>{this.dropFrames(t);this.guarded(()=>this.serial(()=>this.remove(t)));});
  p.on('crash',()=>{this.dropFrames(t);t.error='Tab stopped responding.';this.soon();this.guarded(()=>this.serial(()=>this.recover(t)));});
  p.on('framenavigated',f=>{if(f!==p.mainFrame())this.guarded(()=>this.frameHelper(t,f));});
  p.on('framedetached',f=>this.dropFrame(t,f));
  p.on('request',r=>{if(r.isNavigationRequest()){try{if(r.frame()===p.mainFrame()){t.request=r;t.loading=true;t.error=null;this.docChanged(t,false);}}catch{/* early popup request */}}});
  p.on('requestfailed',r=>{if(r===t.request){if(r.failure()?.errorText!=='net::ERR_ABORTED')t.error='Page could not be loaded.';t.loading=false;t.request=undefined;this.docChanged(t,true);}});
  p.on('load',()=>{t.loading=false;this.soon();this.guarded(()=>this.refresh(t));});
  cdp.on('Page.frameNavigated',e=>{if(e.frame.parentId)return;t.helper.setFrame(e.frame.id);this.pointerReset(t);
   if(e.frame.unreachableUrl||e.frame.url.startsWith('chrome-error:')){t.failedPage=true;t.error='Page could not be loaded.';t.loading=false;}
   else if(safeVisible(e.frame.url)){t.failedPage=false;t.url=e.frame.url.slice(0,8192);t.error=null;}
   else{t.failedPage=true;t.error='Unsupported page.';this.guarded(()=>p.close());}
   this.docChanged(t,true);
  });
  cdp.on('Page.navigatedWithinDocument',e=>{if(safeVisible(e.url)&&e.url===p.url()&&!t.failedPage){t.url=e.url.slice(0,8192);this.soon();}});
  await cdp.send('Page.enable');
  await cdp.send('Browser.setDownloadBehavior',{behavior:'deny'});
  // The helper only adds browser conveniences; a page where it cannot install still browses normally.
  await bounded(t.helper.install(),PAGE_WAIT);
  if(background&&this.active&&this.views.has(this.active)){
   await bounded(p.setViewportSize({width:this.width,height:this.height}),PAGE_WAIT);
   // A page we opened becomes Chromium's active tab; the tab on screen must stay in front (rendering, zoom keys).
   const cur=this.views.get(this.active);if(cur)await bounded(cur.page.bringToFront(),PAGE_WAIT);
   this.state();
  }
  else await this.activate(t);
  this.guarded(()=>this.refresh(t));return t;
 }
 // A cross-site iframe is rendered by another process, out of reach of the tab's helper: it gets its own helper
 // session (at most REMOTE_FRAMES per tab). Same-process frames are already covered and are skipped.
 private async frameHelper(t:Tab,f:Frame){
  this.dropFrame(t,f);
  if(this.closed||t.page.isClosed()||f.isDetached()||t.remote.size>=REMOTE_FRAMES||!/^https?:/i.test(f.url()))return;
  const job=this.ctx.newCDPSession(f);void job.catch(()=>{});
  const s=await bounded(job,PAGE_WAIT).catch(()=>undefined);
  if(!s){void job.then(x=>x.detach()).catch(()=>{});return;}
  if(this.closed||f.isDetached()||!this.views.has(t.id)||t.remote.has(f)||t.remote.size>=REMOTE_FRAMES){void s.detach().catch(()=>{});return;}
  const h=new PageHelper(s,e=>this.helperEvent(t,e));t.remote.set(f,h);
  await bounded(h.install(),PAGE_WAIT);
 }
 private dropFrame(t:Tab,f:Frame){const h=t.remote.get(f);if(h){t.remote.delete(f);h.dispose();}}
 private dropFrames(t:Tab){for(const h of t.remote.values())h.dispose();t.remote.clear();}
 // Every helper but the top document's: same-process subframes and cross-site frames with their own subframes.
 // Only the frame that received the event can give a decisive answer, so the first one wins; a busy frame (an ad
 // running a long script) cannot hide it or hold input for longer than FRAME_WAIT.
 private firstAnswer<T>(t:Tab,method:HelperMethod,decisive:(v:T)=>boolean,...args:(string|number)[]):Promise<T|undefined>{
  return new Promise(resolve=>{
   let pending=0,done=false;
   const finish=(v:T|undefined)=>{if(!done){done=true;clearTimeout(timer);resolve(v);}};
   const timer=setTimeout(()=>finish(undefined),FRAME_WAIT);
   const settle=()=>{if(--pending===0)finish(undefined);};
   const one=(p:Promise<T|undefined>)=>{pending++;void p.then(v=>{if(v!==undefined&&decisive(v))finish(v);},()=>{}).finally(settle);};
   const many=(p:Promise<Promise<T|undefined>[]>)=>{pending++;void p.then(list=>list.forEach(one),()=>{}).finally(settle);};
   many(t.helper.childCalls<T>(method,...args));
   for(const h of t.remote.values()){one(h.call<T>(method,...args));many(h.childCalls<T>(method,...args));}
  });
 }
 private async remove(t:Tab){
  if(!this.views.delete(t.id))return;this.byPage.delete(t.page);if(this.dialog?.tab===t.id)this.dialog=null;
  if(this.active===t.id){await this.resetCapture();this.active=null;const next=[...this.views.values()].at(-1);
   if(next){await this.activate(next);}else if(!this.closed){const p=await this.ctx.newPage();await this.register(p);}}
  this.state();
 }
 // A crashed renderer (e.g. out of memory on a very long chat) is replaced in place instead of
 // closing the tab; one automatic reopen per URL per minute avoids a crash loop.
 private async recover(t:Tab){
  if(this.closed||!this.views.has(t.id))return;
  const url=/^https?:\/\//i.test(t.url)&&safeVisible(t.url)?t.url:null,now=Date.now();
  const last=url?this.crashes.get(url):undefined;
  if(url){this.crashes.delete(url);this.crashes.set(url,now);if(this.crashes.size>32)this.crashes.delete(this.crashes.keys().next().value!);}
  const wasActive=this.active===t.id,keep=!wasActive&&this.active?this.views.get(this.active):undefined;
  this.views.delete(t.id);this.byPage.delete(t.page);if(this.dialog?.tab===t.id)this.dialog=null;
  if(wasActive){await this.resetCapture();this.active=null;}
  void t.page.close().catch(()=>{});
  const next=await this.register(await this.ctx.newPage());
  if(!next)return;
  if(keep&&this.views.has(keep.id))await this.activate(keep);
  if(url&&(last===undefined||now-last>CRASH_LOOP)){
   this.open(next,url);
   this.notice('Trang dùng quá nhiều tài nguyên nên tab bị dừng; đã tự mở lại trang.');
  }else{
   next.retryUrl=url??undefined;next.error='Tab stopped responding.';this.soon();
   this.notice('Trang bị dừng lặp lại do quá tải. Bấm "Thử tải lại" để mở lại.');
  }
  this.state();
 }
 private open(t:Tab,url:string){
  t.loading=true;this.docChanged(t,false);
  void t.page.goto(url,{waitUntil:'commit',timeout:15000}).then(v=>{if(!v){t.loading=false;this.docChanged(t,true);}})
   .catch(()=>{if(!t.page.isClosed()){t.loading=false;t.error='Page could not be loaded.';this.docChanged(t,true);}});
 }
 private async resetCapture(){this.frames.reset(null);this.viewportSeq++;const stop=this.stopCast;this.stopCast=null;if(stop)await stop();}
 private docChanged(t:Tab,settled:boolean){
  t.navigating=!settled;if(this.active!==t.id||this.closed){this.soon();return;}
  this.gesture?.abort();this.frames.reset(null);const epoch=++this.viewportSeq;
  this.state(true);
  if(settled&&this.attached)this.guarded(()=>this.serial(async()=>{if(this.active===t.id&&this.attached&&epoch===this.viewportSeq&&!this.closed)await this.activate(t);}));
 }
 private async activate(t:Tab){if(this.closed||t.page.isClosed())return;
  this.gesture?.abort();const old=this.active&&this.views.get(this.active);if(old)await old.input.release();
  // The find bar belongs to the tab being left; Chrome hides its highlights with it.
  if(old&&old!==t)this.guarded(()=>bounded(old.helper.call('findStop',false),PAGE_WAIT));
  if(this.dialog&&this.dialog.tab!==t.id){await this.dialog.value.dismiss().catch(()=>{});this.dialog=null;}
  await this.resetCapture();this.active=t.id;await bounded(t.page.setViewportSize({width:this.width,height:this.height}),PAGE_WAIT);
  await bounded(t.page.bringToFront(),PAGE_WAIT);this.state(true);if(!this.attached||t.navigating)return;
  this.emit({kind:'cursor',generation:this.generation,tabId:t.id,cursor:t.cursor});
  const view={generation:this.generation,tabId:t.id,viewportSeq:this.viewportSeq,width:this.width,height:this.height};
  this.frames.reset(view);
  const fail=()=>{t.error='Tab capture unavailable.';this.soon();};
  try{const stop=await startCast(this.ctx,t.page,view,this.frames,fail);
   if(!this.attached||this.viewportSeq!==view.viewportSeq||this.active!==t.id){await stop();return;}this.stopCast=stop;}
  catch{fail();throw Error('Tab capture unavailable');}
 }
 async attach(gen:number){return this.serial(async()=>{
  if(this.dead)throw Error('Browser is not running');this.generation=gen;this.attached=true;this.acknowledged.clear();
  let t=this.active&&this.views.get(this.active);if(!t){const p=this.ctx.pages()[0]||await this.ctx.newPage();t=await this.register(p);}
  else await this.activate(t);if(!t)throw Error('Unable to open a tab');this.state(true);
 });}
 async detach(){this.attached=false;this.gesture?.abort();this.frames.reset(null);
  if(this.dialog){this.guarded(()=>this.dialog?.value.dismiss()??Promise.resolve());this.dialog=null;}
  return this.serial(async()=>{const t=this.active&&this.views.get(this.active);if(t)await t.input.release();await this.resetCapture();});
 }
 // Real Chromium zoom: crisp frames, per-site level, and the page still gets the key first, like Chrome.
 private async zoom(t:Tab,action:ZoomAction){
  if(this.closed||t.page.isClosed())return;
  // Chromium zooms its own active tab, which must be the one on screen (a new background tab may have taken that place).
  await bounded(t.page.bringToFront(),PAGE_WAIT);
  const win=await bounded((t.cdp.send as unknown as (m:string)=>Promise<{bounds?:{left?:number;top?:number}}>)('Browser.getWindowForTarget'),PAGE_WAIT);
  const left=Math.max(0,Math.round(win?.bounds?.left??0)),top=Math.max(0,Math.round(win?.bounds?.top??0));
  this.x11??=new X11Zoom();
  if(!await this.x11.zoom(action,left+1,top+1))this.notice('Không thể thu phóng trang lúc này.');
 }
 // When a page stops a right click without cancelling it, Chromium opens its own menu on the private display,
 // where it would stay open and swallow the zoom keys. Escape, sent to the display, closes that menu.
 private closeNativeMenu(){
  if(process.platform!=='linux'||this.closed)return;
  const x11=this.x11??=new X11Zoom();
  setTimeout(()=>{if(!this.closed)this.guarded(()=>x11.escape());},150).unref?.();
 }
 // Did the page consume the event? The frame that received it answers: the top document, a same-process subframe or
 // a cross-site frame with its own helper. No answer at all (frame limit reached, helper missing) counts as not consumed.
 private async taken(t:Tab,method:'keyTaken'|'wheelTaken',...args:(string|number)[]){
  const top=await bounded(t.helper.call<number>(method,...args),INPUT_WAIT);
  if(top===0||top===1)return top===1;
  return await this.firstAnswer<number>(t,method,v=>v===0||v===1,...args)===1;
 }
 private async zoomWheel(t:Tab,m:Packet,w:number,h:number){
  const since=Date.now();
  await t.input.handle(m,w,h,t.zoom);
  if(await this.taken(t,'wheelTaken',since)){t.zoomAcc=0;return;}
  t.zoomAcc+=m.deltaY;
  for(let i=0;i<4&&Math.abs(t.zoomAcc)>=100;i++){const dir=t.zoomAcc<0?'in':'out';t.zoomAcc-=Math.sign(t.zoomAcc)*100;await this.zoom(t,dir);}
 }
 // The page's own handlers decide first; our menu replaces Chromium's, which nobody could see on the private display.
 // Linux and macOS raise contextmenu on press, Windows on release: `pending` names the release to wait for.
 private async menu(t:Tab,since:number,pending=''){
  type Answer={seen?:boolean;page?:boolean;native?:boolean;info?:unknown};
  let r=await bounded(t.helper.call<Answer>('takeMenu',since),PAGE_WAIT),sub=false;
  if(!r?.seen){const k=await this.firstAnswer<Answer>(t,'takeMenu',v=>!!v?.seen,since);if(k){r=k;sub=true;}}
  if(!r?.seen&&pending){t.menuPending=pending;t.menuSince=since;return;}
  t.menuPending=undefined;
  if(r?.native)this.closeNativeMenu();
  if(r?.page)return;
  const info=r?.seen?cleanMenu(r.info):null,z=t.zoom||1;
  // A subframe reports positions in its own viewport; the owner's click position is used for its menu.
  const at=info&&!sub?info:null;
  this.emit({kind:'contextMenu',generation:this.generation,tabId:t.id,viewportSeq:this.viewportSeq,...(info??{}),
   x:at?unit(at.x*z/this.width):-1,y:at?unit(at.y*z/this.height):-1});
 }
 private async shortcut(t:Tab,m:Packet,command:string,w:number,h:number){
  const since=Date.now();
  await t.input.handle(m,w,h,t.zoom);
  if(command==='menu'){await this.menu(t,since,m.code);return;}
  const taken=await this.taken(t,'keyTaken',m.code,since);
  if(uiShortcuts.has(command)){this.emit({kind:'shortcut',generation:this.generation,tabId:t.id,command,taken});return;}
  if(taken)return;
  if(command==='reload'||command==='hard-reload'){this.navigate(t,'reload',undefined,command==='hard-reload');return;}
  if(command==='back'||command==='forward'){if(command==='back'?t.canBack:t.canForward)this.navigate(t,command);return;}
  if(command==='stop'){if(t.loading)await bounded(t.cdp.send('Page.stopLoading'),PAGE_WAIT);return;}
  const tabs=[...this.views.values()],i=tabs.indexOf(t);
  const next=command==='tab-next'?tabs[(i+1)%tabs.length]:command==='tab-prev'?tabs[(i-1+tabs.length)%tabs.length]:
   command==='tab-last'?tabs.at(-1):tabs[Number(command.slice(4))-1];
  if(next&&next!==t)await this.activate(next);
 }
 private async input(t:Tab,m:Packet){
  const w=this.width/t.zoom,h=this.height/t.zoom;
  const mod=toCdpModifiers(Number.isInteger(m.modifiers)?m.modifiers:0);
  if(m.kind==='pointer'&&m.action==='down'){
   if(m.button==='middle'||m.button==='left'&&(mod&2)&&!(mod&8))this.backgroundUntil=Date.now()+2000;
   if(m.button==='right'){const since=Date.now();await t.input.handle(m,w,h,t.zoom);await this.menu(t,since,'mouse');return;}
  }
  if(t.menuPending&&m.action==='up'&&(m.kind==='pointer'?m.button==='right'&&t.menuPending==='mouse':m.kind==='key'&&m.code===t.menuPending)){
   await t.input.handle(m,w,h,t.zoom);await this.menu(t,t.menuSince??0);return;
  }
  if(m.kind==='wheel'&&(mod&2)){await this.zoomWheel(t,m,w,h);return;}
  if(m.kind==='key'&&m.action==='down'){const command=browserShortcut(shortcutCode(m.key,m.code),mod);if(command){await this.shortcut(t,m,command,w,h);return;}}
  await t.input.handle(m,w,h,t.zoom);
 }
 private navigate(cur:Tab,kind:string,url?:unknown,hard=false){
  const navOptions={waitUntil:'commit' as const,timeout:15000};let job:Promise<unknown>;
  if(kind==='navigate')job=cur.page.goto(manualUrl(url),navOptions);
  else if(kind==='back')job=cur.page.goBack(navOptions);
  else if(kind==='forward')job=cur.page.goForward(navOptions);
  else if(kind==='reload'&&cur.retryUrl&&cur.page.url()==='about:blank'){job=cur.page.goto(cur.retryUrl,navOptions);cur.retryUrl=undefined;}
  else if(kind==='reload'&&hard)job=cur.cdp.send('Page.reload',{ignoreCache:true}).then(()=>true);
  else if(kind==='reload')job=cur.page.reload(navOptions);
  else throw Error('Unsupported control');
  cur.error=null;cur.loading=true;this.docChanged(cur,false);
  // Navigations may wait on network, dialogs or redirects. Do not stall input and ACKs.
  void job.then(v=>{if(!v){cur.loading=false;this.docChanged(cur,true);}}).catch(()=>{if(!cur.page.isClosed()){cur.loading=false;cur.error='Page could not be loaded.';this.docChanged(cur,true);}});
 }
 private async newTab(url:string|null,background:boolean){
  if(this.views.size>=8)throw Error('Maximum of 8 tabs');
  const t=await this.register(await this.ctx.newPage(),background&&!!url);
  if(t&&url)this.open(t,url);
 }
 async command(m:Packet):Promise<void>{
  if(!this.attached||this.closed||this.generation!==m.generation)throw Error('Stale controller');
  if(m.kind==='dialog.reply'){const d=this.dialog;if(!d||d.id!==m.dialogId||d.tab!==this.active)throw Error('Stale dialog');
   this.dialog=null;this.state(true);if(m.accept)await d.value.accept(m.promptText);else await d.value.dismiss();return;
  }
  await this.serial(async()=>{
   if(!this.attached||this.generation!==m.generation||this.closed)throw Error('Stale controller');
   const cur=this.active?this.views.get(this.active):null;
   if(m.kind==='tab.new'){await this.newTab(m.url===undefined?null:manualUrl(m.url),!!m.background);return;}
   if(m.kind==='tab.reopen'){const url=this.closedTabs.pop();if(url)await this.newTab(url,false);return;}
   if(m.kind==='tab.activate'||m.kind==='tab.close'){const t=this.views.get(m.tabId);if(!t)throw Error('Tab is closed');
    if(m.kind==='tab.activate')await this.activate(t);
    else{if(/^https?:\/\//i.test(t.url)){this.closedTabs.push(t.url);if(this.closedTabs.length>CLOSED_TABS)this.closedTabs.shift();}await t.page.close();await this.remove(t);}return;}
   if(!cur)throw Error('No active tab');
   if(m.kind==='viewport'){if(!Number.isInteger(m.width)||!Number.isInteger(m.height)||m.width<1||m.width>1440||m.height<1||m.height>900)throw Error('Invalid viewport');
    if(this.width!==m.width||this.height!==m.height){this.width=m.width;this.height=m.height;await this.activate(cur);}else this.state(true);return;}
   if(m.tabId!==cur.id)throw Error('Stale tab');
   if(inputs.has(m.kind)){
    if(this.dialog||cur.navigating||cur.failedPage||!matchesFocus(m,{generation:this.generation,tabId:cur.id,viewportSeq:this.viewportSeq})||!safeVisible(cur.page.url()))throw Error('Page focus changed');
    if(m.kind.startsWith('clipboard.')){
     if(this.acknowledged.has(m.reqId))throw Error('Clipboard gesture already consumed');
     this.acknowledged.add(m.reqId);if(this.acknowledged.size>256)this.acknowledged.delete(this.acknowledged.values().next().value!);
     const ctl=new AbortController();this.gesture=ctl;const check=()=>{if(ctl.signal.aborted||!this.attached||this.generation!==m.generation||this.active!==cur.id||this.viewportSeq!==m.viewportSeq||cur.navigating||cur.page.isClosed())throw Error('Page focus changed');};
     const reads=m.kind==='clipboard.copy'||m.kind==='clipboard.cut',plain=m.kind==='clipboard.paste'&&m.plain===true;
     const gesture=async()=>{const key=m.kind==='clipboard.copy'?'c':m.kind==='clipboard.cut'?'x':'v';check();await cur.input.release();check();
      try{await cur.page.keyboard.down('Control');check();if(plain){await cur.page.keyboard.down('Shift');check();}await cur.page.keyboard.down(key);check();}
      finally{await cur.page.keyboard.up(key).catch(()=>{});if(plain)await cur.page.keyboard.up('Shift').catch(()=>{});await cur.page.keyboard.up('Control').catch(()=>{});}check();};
     try{if(reads){const text=await this.clip.copy(gesture,ctl.signal);check();this.emit({kind:'clipboardResult',generation:this.generation,reqId:m.reqId,text});}
      else if(m.kind==='clipboard.image')await this.clip.pasteImage(m.png,gesture,ctl.signal);
      else await this.clip.paste(m.text,gesture,ctl.signal);}
     catch(e){ctl.abort();throw e;}
     finally{if(this.gesture===ctl)this.gesture=null;}return;
    }
    await this.input(cur,m);return;
   }
   if(m.kind==='zoom'){await this.zoom(cur,m.action);return;}
   if(m.kind==='find'){
    const r=await bounded(cur.helper.call<{matches?:number;active?:number}>('find',m.query,!!m.forward,!!m.again),PAGE_WAIT);
    const count=(v:unknown)=>Number.isInteger(v)?Math.max(0,Math.min(1000,v as number)):0;
    this.emit({kind:'findResult',generation:this.generation,tabId:cur.id,query:m.query,matches:count(r?.matches),active:count(r?.active)});return;
   }
   if(m.kind==='find.stop'){await bounded(cur.helper.call('findStop',!!m.select),PAGE_WAIT);return;}
   if(m.kind==='stop'){if(cur.loading)await bounded(cur.cdp.send('Page.stopLoading'),PAGE_WAIT);return;}
   if(this.dialog)throw Error('Reply to dialog first');
   this.navigate(cur,m.kind,m.url,m.hard===true);
  });
 }
 async close(){if(this.stopping)return this.stopping;this.closed=true;this.attached=false;this.gesture?.abort();this.frames.reset(null);
  clearInterval(this.tick);clearInterval(this.polling);clearTimeout(this.stateTimer);this.x11?.close();
  this.stopping=(async()=>{try{await this.ctx.close();}catch(e){if(!this.stopped&&this.ctx.browser()?.isConnected()!==false)throw e;}
   await this.clip.waitForIdle();await rm(this.profile,{recursive:true,force:true,maxRetries:5,retryDelay:200});})();return this.stopping;
 }
}
export async function launchSession(opts:WorkerOptions,emit:(p:Packet)=>void,canFrame:()=>boolean){
 const proxy=new URL(opts.proxy);if(proxy.protocol!=='http:'||!proxy.hostname||proxy.username||proxy.password||proxy.pathname!=='/'||proxy.search||proxy.hash)throw Error('Private HTTP egress proxy required');
 const profile=await newProfile(opts.profileRoot);
 try{
  const dir=path.join(profile,'Default');await mkdir(dir,{mode:0o700});
  await writeFile(path.join(dir,'Preferences'),JSON.stringify({credentials_enable_service:false,profile:{password_manager_enabled:false,default_content_setting_values:{notifications:2,geolocation:2,media_stream_mic:2,media_stream_camera:2,clipboard:2,automatic_downloads:2}},autofill:{profile_enabled:false,credit_card_enabled:false}}),{mode:0o600});
  const env:Record<string,string>={};for(const k of ['DISPLAY','XAUTHORITY','LANG','PATH','LD_LIBRARY_PATH','HOME','TMPDIR','XDG_RUNTIME_DIR','SystemRoot','WINDIR','TEMP','TMP','LOCALAPPDATA','USERPROFILE','ProgramFiles','ProgramFiles(x86)','COMSPEC']){
    if(process.env[k])env[k]=process.env[k]!;
  }
  const args=['--disable-quic','--disable-background-networking','--disable-sync','--disable-extensions','--disable-component-update','--disable-save-password-bubble','--password-store=basic','--disable-breakpad','--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--disable-blink-features=FileSystemAccessLocal','--disable-features=AutofillServerCommunication,MediaRouter','--proxy-bypass-list=<-loopback>'];
  if(process.platform==='linux')args.push('--ozone-platform=x11');
  if(process.platform==='linux'){env.HOME=profile;env.XDG_CONFIG_HOME=path.join(profile,'.config');env.XDG_CACHE_HOME=path.join(profile,'.cache');}
  const ctx=await chromium.launchPersistentContext(profile,{chromiumSandbox:true,headless:!!opts.headless,executablePath:opts.executablePath,acceptDownloads:false,serviceWorkers:'block',permissions:[],proxy:{server:proxy.origin,bypass:'<-loopback>'},viewport:{width:1280,height:720},deviceScaleFactor:1,args,env});
  try{
   await ctx.route('**/*',r=>{const u=r.request().url();let ok;try{manualUrl(u);ok=/^https?:\/\//i.test(u);}catch{ok=false;}return (ok?r.continue():r.abort('blockedbyclient')).catch(()=>{});});
   return new BrowserSession(ctx,profile,emit,canFrame);
  }catch(e){await ctx.close().catch(()=>{});throw e;}
 }catch(e){await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200});throw e;}
}

