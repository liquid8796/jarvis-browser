import type {BrowserContext,Page,CDPSession} from 'playwright';
import type {Focus} from './input.js';
import {safeVisible} from './tabs.js';
export type View=Focus&{width:number;height:number};
export type Frame=View&{kind:'frame';jpeg:string;frameSeq:number};
// Frames reach the owner at most this often; the gateway further paces them to what the owner's link absorbs.
export const MAX_FPS=20;
export class LatestFrame{
 private active:View|null=null;private pending:Frame|null=null;private n=0;private last=-Infinity;
 constructor(private canWrite:()=>boolean,private output:(f:Frame)=>void,private now=()=>performance.now(),private fps=MAX_FPS){}
 reset(view:View|null){this.pending=null;this.active=view;this.last=-Infinity;}
 put(view:View,jpeg:string){
  const a=this.active;if(!a||a.generation!==view.generation||a.tabId!==view.tabId||a.viewportSeq!==view.viewportSeq||
    !jpeg.length||jpeg.length>Math.ceil(2*1024*1024/3)*4||Buffer.byteLength(jpeg,'base64')>2*1024*1024)return;
  this.pending={kind:'frame',...view,jpeg,frameSeq:++this.n};this.flush();
 }
 flush(){if(this.pending&&this.canWrite()&&this.now()-this.last>=1000/this.fps){const p=this.pending;this.pending=null;this.last=this.now();this.output(p);}}
}
// Motion (scrolling, typing, video) is sent at a lighter JPEG quality; once the page is still for a moment
// one sharper frame replaces it, so text reads crisply without paying for that quality on every frame.
export const MOTION_QUALITY=60,STILL_QUALITY=86,STILL_AFTER=280;
// Dedicated CDP session for EACH activation and resize. Late frames cannot be relabeled.
// Acks are paced to the forwarding rate: Chromium encodes no faster than frames can be used,
// which keeps compositor/JPEG work from starving heavy pages of CPU.
const ACK_INTERVAL=1000/MAX_FPS;
export async function startCast(ctx:BrowserContext,page:Page,view:View,frames:LatestFrame,failed:()=>void){
 const session=await ctx.newCDPSession(page); let live=true,received=false,lastAck=-Infinity,motion=0,lastData='';
 let still:ReturnType<typeof setTimeout>|undefined;
 const feed=(jpeg:string,w:number,h:number)=>{
   if(live&&w===view.width&&h===view.height&&safeVisible(page.url())){received=true;frames.put(view,jpeg);}
 };
 const sharpen=()=>{
  clearTimeout(still);
  still=setTimeout(()=>{
   const seen=motion;
   void session.send('Page.captureScreenshot',{format:'jpeg',quality:STILL_QUALITY,fromSurface:true,captureBeyondViewport:false}).then(e=>{
    // A newer motion frame wins over a still capture that raced it.
    if(seen===motion)feed(e.data,view.width,view.height);
   }).catch(()=>{});
  },STILL_AFTER);still.unref?.();
 };
 session.on('Page.screencastFrame',e=>{
  // A still capture forces one redraw of unchanged content. That identical frame is not motion: the owner
  // already has this picture (or the sharper still), and re-arming on it would capture stills forever.
  const changed=e.data!==lastData;lastData=e.data;
  if(changed){motion++;feed(e.data,e.metadata.deviceWidth,e.metadata.deviceHeight);sharpen();}
  const ack=()=>{lastAck=performance.now();if(live)void session.send('Page.screencastFrameAck',{sessionId:e.sessionId}).catch(()=>{});};
  const wait=lastAck+ACK_INTERVAL-performance.now();
  if(wait>0)setTimeout(ack,wait).unref();else ack();
 });
 try {await session.send('Page.startScreencast',{format:'jpeg',quality:MOTION_QUALITY,maxWidth:view.width,maxHeight:view.height,everyNthFrame:1});}
 catch(e){live=false;await session.detach().catch(()=>{});throw e;}
 // Static pages need an immediate view after reconnect. Only after capability probe passed.
 void session.send('Page.captureScreenshot',{format:'jpeg',quality:STILL_QUALITY,fromSurface:true,captureBeyondViewport:false}).then(e=>{
  if(!received)feed(e.data,view.width,view.height);
 }).catch(()=>{if(live&&!received)failed();});
 return async()=>{live=false;clearTimeout(still);await session.detach().catch(()=>{});};
}
