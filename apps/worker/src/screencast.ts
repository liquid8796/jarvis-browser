import type {BrowserContext,Page,CDPSession} from 'playwright';
import type {Focus} from './input.js';
import {safeVisible} from './tabs.js';
export type View=Focus&{width:number;height:number};
export type Frame=View&{kind:'frame';jpeg:string;frameSeq:number};
export class LatestFrame{
 private active:View|null=null;private pending:Frame|null=null;private n=0;private last=-Infinity;
 constructor(private canWrite:()=>boolean,private output:(f:Frame)=>void,private now=()=>performance.now()){}
 reset(view:View|null){this.pending=null;this.active=view;this.last=-Infinity;}
 put(view:View,jpeg:string){
  const a=this.active;if(!a||a.generation!==view.generation||a.tabId!==view.tabId||a.viewportSeq!==view.viewportSeq||
    !jpeg.length||jpeg.length>Math.ceil(2*1024*1024/3)*4||Buffer.byteLength(jpeg,'base64')>2*1024*1024)return;
  this.pending={kind:'frame',...view,jpeg,frameSeq:++this.n};this.flush();
 }
 flush(){if(this.pending&&this.canWrite()&&this.now()-this.last>=1000/15){const p=this.pending;this.pending=null;this.last=this.now();this.output(p);}}
}
// Dedicated CDP session for EACH activation and resize. Late frames cannot be relabeled.
export async function startCast(ctx:BrowserContext,page:Page,view:View,frames:LatestFrame,failed:()=>void){
 const session=await ctx.newCDPSession(page); let live=true,received=false;
 const feed=(jpeg:string,w:number,h:number)=>{
   if(live&&w===view.width&&h===view.height&&safeVisible(page.url())){received=true;frames.put(view,jpeg);}
 };
 session.on('Page.screencastFrame',e=>{
  void session.send('Page.screencastFrameAck',{sessionId:e.sessionId}).catch(()=>{});
  feed(e.data,e.metadata.deviceWidth,e.metadata.deviceHeight);
 });
 try {await session.send('Page.startScreencast',{format:'jpeg',quality:72,maxWidth:view.width,maxHeight:view.height,everyNthFrame:1});}
 catch(e){live=false;await session.detach().catch(()=>{});throw e;}
 // Static pages need an immediate view after reconnect. Only after capability probe passed.
 void session.send('Page.captureScreenshot',{format:'jpeg',quality:72,fromSurface:true,captureBeyondViewport:false}).then(e=>{
  if(!received)feed(e.data,view.width,view.height);
 }).catch(()=>{if(live&&!received)failed();});
 return async()=>{live=false;await session.detach().catch(()=>{});};
}
