import {chromium,type BrowserContext,type Page,type CDPSession,type Dialog,type Request} from 'playwright';
import {mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {newProfile} from './profiles.js';
import {safeVisible,manualUrl} from './tabs.js';
import {ManualInput,matchesFocus} from './input.js';
import {LatestFrame,startCast} from './screencast.js';
import {ClipboardBroker} from './clipboard.js';
import type {Packet} from './wire.js';

export type WorkerOptions={profileRoot:string;proxy:string;executablePath?:string;headless?:boolean};
interface Tab {id:string;page:Page;cdp:CDPSession;input:ManualInput;url:string;title:string;
 loading:boolean;error:string|null;canBack:boolean;canForward:boolean;failedPage:boolean;navigating:boolean;request?:Request;}
const inputs=new Set(['pointer','wheel','key','text','composition','clipboard.copy','clipboard.paste']);
export class BrowserSession{
 private views=new Map<string,Tab>();private byPage=new Map<Page,Tab>();private active:string|null=null;
 private generation=0;private viewportSeq=0;private width=1280;private height=720;private attached=false;
 private closed=false;private stopping:Promise<void>|null=null;private stopped=false;
 private dialog:{id:string;tab:string;value:Dialog}|null=null;private acknowledged=new Set<string>();
 private stopCast:(()=>Promise<void>)|null=null;private frames:LatestFrame;private clip=new ClipboardBroker();
 private gesture:AbortController|null=null;
 private tick:ReturnType<typeof setInterval>;private polling:ReturnType<typeof setInterval>;private pollingNow=false;
 private queue=Promise.resolve(); private lastState='';private stateTimer:ReturnType<typeof setTimeout>|undefined;
 constructor(private ctx:BrowserContext,private profile:string,private emit:(p:Packet)=>void,canFrame:()=>boolean){
  this.frames=new LatestFrame(canFrame,f=>this.emit(f));
  this.tick=setInterval(()=>this.frames.flush(),40);this.tick.unref();
  this.polling=setInterval(()=>{if(!this.pollingNow&&this.attached&&!this.dialog){
    this.pollingNow=true;const t=this.active?this.views.get(this.active):null;
    void (t?this.refresh(t):Promise.resolve()).finally(()=>{this.pollingNow=false;});
  }},400);this.polling.unref();
  this.ctx.on('page',p=>{this.gesture?.abort();this.earlyPage(p);void this.serial(()=>this.register(p)).catch(()=>{});});
  this.ctx.on('close',()=>{if(!this.closed){this.stopped=true;if(this.attached)this.emit({kind:'error',generation:this.generation,message:'Chromium stopped. Reconnect to start a new session.'});}});
 }
 get dead(){return this.stopped||this.closed;}
 private serial<T>(fn:()=>Promise<T>):Promise<T>{const cur=this.queue.then(fn);this.queue=cur.then(()=>{},()=>{});return cur;}
 private guarded(fn:()=>Promise<unknown>){void fn().catch(()=>{});}
 private state(force=false){if(this.closed||!this.attached)return;
  const data={kind:'state',generation:this.generation,activeTabId:this.active,tabs:[...this.views.values()].map(({id,url,title,loading,error,canBack,canForward})=>({id,url,title,loading,error,canBack,canForward})),viewportSeq:this.viewportSeq,width:this.width,height:this.height,dialog:this.dialog&&this.dialog.tab===this.active?{id:this.dialog.id,type:this.dialog.value.type(),message:this.dialog.value.message().slice(0,2048)}:null};
  const key=JSON.stringify(data);if(force||key!==this.lastState){this.lastState=key;this.emit(data);}
 }
 private soon(){if(!this.stateTimer)this.stateTimer=setTimeout(()=>{this.stateTimer=undefined;this.state();},12);}
 private early=new WeakSet<Page>();
 private earlyPage(p:Page){if(this.early.has(p))return;this.early.add(p);
  p.on('filechooser',f=>{this.guarded(()=>f.setFiles([]));const tab=this.byPage.get(p);if(tab){tab.error='File uploads are disabled.';this.soon();}});
  p.on('download',d=>{this.guarded(()=>d.cancel());const t=this.byPage.get(p);if(t){t.error='Downloads are disabled.';this.soon();}});
  p.on('dialog',d=>{
    const tab=this.byPage.get(p);if(!this.attached||!tab||tab.id!==this.active||this.dialog||d.type()==='beforeunload'){this.guarded(()=>d.dismiss());return;}
    this.dialog={id:randomUUID(),tab:tab.id,value:d};this.state(true);
  });
 }
 private async refresh(t:Tab){
  if(t.page.isClosed()||this.closed||this.dialog)return;
  try{const [nav,title]=await Promise.all([t.cdp.send('Page.getNavigationHistory'),t.page.title()]);
  if(this.closed||!this.views.has(t.id))return;
  if(!t.failedPage)t.title=title.slice(0,256);t.canBack=nav.currentIndex>0;t.canForward=nav.currentIndex<nav.entries.length-1;this.soon();
  }catch{/* tab closed while reading metadata */}
 }
 private async register(p:Page):Promise<Tab|undefined>{
  if(this.closed||p.isClosed())return;
  const known=this.byPage.get(p);if(known)return known;
  if(this.views.size>=8){await p.close().catch(()=>{});const t=this.active&&this.views.get(this.active);if(t){t.error='Maximum of 8 tabs.';this.soon();}return;}
  this.earlyPage(p);
  if(!safeVisible(p.url())){await p.close().catch(()=>{});return;}
  const cdp=await this.ctx.newCDPSession(p);const id=randomUUID();
  // Method names here come only from ManualInput's internal whitelist, not from the wire.
  const send=cdp.send.bind(cdp) as (method:string,params:Record<string,unknown>)=>Promise<unknown>;
  const t:Tab={id,page:p,cdp,input:new ManualInput(send),url:p.url(),title:'',canBack:false,canForward:false,loading:false,error:null,failedPage:false,navigating:false};
  this.views.set(id,t);this.byPage.set(p,t);
  p.on('close',()=>{this.guarded(()=>this.serial(()=>this.remove(t)));});
  p.on('crash',()=>{t.error='Tab stopped responding.';this.soon();this.guarded(()=>p.close());});
  p.on('request',r=>{if(r.isNavigationRequest()){try{if(r.frame()===p.mainFrame()){t.request=r;t.loading=true;t.error=null;this.docChanged(t,false);}}catch{/* early popup request */}}});
  p.on('requestfailed',r=>{if(r===t.request){if(r.failure()?.errorText!=='net::ERR_ABORTED')t.error='Page could not be loaded.';t.loading=false;t.request=undefined;this.docChanged(t,true);}});
  p.on('load',()=>{t.loading=false;this.soon();this.guarded(()=>this.refresh(t));});
  cdp.on('Page.frameNavigated',e=>{if(e.frame.parentId)return;
   if(e.frame.unreachableUrl||e.frame.url.startsWith('chrome-error:')){t.failedPage=true;t.error='Page could not be loaded.';t.loading=false;}
   else if(safeVisible(e.frame.url)){t.failedPage=false;t.url=e.frame.url.slice(0,8192);t.error=null;}
   else{t.failedPage=true;t.error='Unsupported page.';this.guarded(()=>p.close());}
   this.docChanged(t,true);
  });
  cdp.on('Page.navigatedWithinDocument',e=>{if(safeVisible(e.url)&&e.url===p.url()&&!t.failedPage){t.url=e.url.slice(0,8192);this.soon();}});
  await cdp.send('Page.enable');
  await cdp.send('Browser.setDownloadBehavior',{behavior:'deny'});
  await this.activate(t);
  this.guarded(()=>this.refresh(t));return t;
 }
 private async remove(t:Tab){
  if(!this.views.delete(t.id))return;this.byPage.delete(t.page);if(this.dialog?.tab===t.id)this.dialog=null;
  if(this.active===t.id){await this.resetCapture();this.active=null;const next=[...this.views.values()].at(-1);
   if(next){await this.activate(next);}else if(!this.closed){const p=await this.ctx.newPage();await this.register(p);}}
  this.state();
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
  if(this.dialog&&this.dialog.tab!==t.id){await this.dialog.value.dismiss().catch(()=>{});this.dialog=null;}
  await this.resetCapture();this.active=t.id;await t.page.setViewportSize({width:this.width,height:this.height});
  await t.page.bringToFront();this.state(true);if(!this.attached||t.navigating)return;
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
 async command(m:Packet):Promise<void>{
  if(!this.attached||this.closed||this.generation!==m.generation)throw Error('Stale controller');
  if(m.kind==='dialog.reply'){const d=this.dialog;if(!d||d.id!==m.dialogId||d.tab!==this.active)throw Error('Stale dialog');
   this.dialog=null;this.state(true);if(m.accept)await d.value.accept(m.promptText);else await d.value.dismiss();return;
  }
  await this.serial(async()=>{
   if(!this.attached||this.generation!==m.generation||this.closed)throw Error('Stale controller');
   const cur=this.active?this.views.get(this.active):null;
   if(m.kind==='tab.new'){if(this.views.size>=8)throw Error('Maximum of 8 tabs');await this.register(await this.ctx.newPage());return;}
   if(m.kind==='tab.activate'||m.kind==='tab.close'){const t=this.views.get(m.tabId);if(!t)throw Error('Tab is closed');
    if(m.kind==='tab.activate')await this.activate(t);else{await t.page.close();await this.remove(t);}return;}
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
     const gesture=async()=>{const key=m.kind==='clipboard.copy'?'c':'v';check();await cur.input.release();check();
      try{await cur.page.keyboard.down('Control');check();await cur.page.keyboard.down(key);check();}
      finally{await cur.page.keyboard.up(key).catch(()=>{});await cur.page.keyboard.up('Control').catch(()=>{});}check();};
     try{if(m.kind==='clipboard.copy'){const text=await this.clip.copy(gesture,ctl.signal);check();this.emit({kind:'clipboardResult',generation:this.generation,reqId:m.reqId,text});}
      else await this.clip.paste(m.text,gesture,ctl.signal);}
     catch(e){ctl.abort();throw e;}
     finally{if(this.gesture===ctl)this.gesture=null;}return;
    }
    await cur.input.handle(m,this.width,this.height);return;
   }
   if(this.dialog)throw Error('Reply to dialog first');
   const navOptions={waitUntil:'commit' as const,timeout:15000};let job:Promise<unknown>;
   if(m.kind==='navigate')job=cur.page.goto(manualUrl(m.url),navOptions);
   else if(m.kind==='back')job=cur.page.goBack(navOptions);
   else if(m.kind==='forward')job=cur.page.goForward(navOptions);
   else if(m.kind==='reload')job=cur.page.reload(navOptions);
   else throw Error('Unsupported control');
   cur.error=null;cur.loading=true;this.docChanged(cur,false);
   // Navigations may wait on network, dialogs or redirects. Do not stall input and ACKs.
   void job.then(v=>{if(!v){cur.loading=false;this.docChanged(cur,true);}}).catch(()=>{if(!cur.page.isClosed()){cur.loading=false;cur.error='Page could not be loaded.';this.docChanged(cur,true);}});
  });
 }
 async close(){if(this.stopping)return this.stopping;this.closed=true;this.attached=false;this.gesture?.abort();this.frames.reset(null);
  clearInterval(this.tick);clearInterval(this.polling);clearTimeout(this.stateTimer);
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

