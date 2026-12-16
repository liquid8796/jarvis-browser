import type { Intent } from './keyboard.ts';
import { withinTextLimit } from './clipboard.ts';
const textWireLimit=6*65536+1024,encoder=new TextEncoder();
export function serializeIntent(intent:Intent,generation:number,seq:number){
  const paste=intent.kind==='clipboard.paste';
  if(paste&&(typeof intent.text!=='string'||!withinTextLimit(intent.text)))return null;
  const data=JSON.stringify({...intent,generation,seq});
  return encoder.encode(data).length<=(paste?textWireLimit:65536)?data:null;
}
export interface BrowserTab{id:string;title:string;url:string;canBack:boolean;canForward:boolean;loading:boolean;error:string|null}
export interface BrowserState{kind:'state';generation:number;activeTabId:string|null;tabs:BrowserTab[];viewportSeq:number;width:number;height:number;dialog:null|{id:string;type:string;message:string}}
export interface FrameHeader{generation:number;tabId:string;viewportSeq:number;frameSeq:number;width:number;height:number}
export interface Frame{header:FrameHeader;bytes:Uint8Array<ArrayBuffer>}
export type Phase='connecting'|'live'|'retrying'|'offline'|'ended';
export function imagePoint(rect:{left:number;top:number;width:number;height:number},width:number,height:number,clientX:number,clientY:number,clamp=false){
  const scale=Math.min(rect.width/width,rect.height/height);if(!Number.isFinite(scale)||scale<=0)return null;
  const w=width*scale,h=height*scale,x=(clientX-rect.left-(rect.width-w)/2)/w,y=(clientY-rect.top-(rect.height-h)/2)/h;
  if(!clamp&&(x<0||x>1||y<0||y>1))return null;
  return {x:Math.max(0,Math.min(1,x)),y:Math.max(0,Math.min(1,y))};
}
export const acceptsFrame=(state:Pick<BrowserState,'generation'|'activeTabId'|'viewportSeq'|'width'|'height'>|null,h:FrameHeader,last:number)=>!!state&&h.generation===state.generation&&h.tabId===state.activeTabId&&h.viewportSeq===state.viewportSeq&&h.frameSeq>last&&h.width===state.width&&h.height===state.height;
const safe=(x:unknown)=>Number.isSafeInteger(x)&&(x as number)>=0;
export function decodeFrame(buffer:ArrayBuffer):Frame|null{
  if(buffer.byteLength<9||buffer.byteLength>2097152+4100)return null;
  const len=new DataView(buffer).getUint32(0);if(len<2||len>4096||len+8>buffer.byteLength)return null;
  try{const header=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array(buffer,4,len)));
    if(!header||!['generation','frameSeq','viewportSeq','width','height'].every(k=>safe(header[k]))||!header.width||!header.height||header.width>1440||header.height>900||typeof header.tabId!=='string'||!header.tabId||header.tabId.length>128)return null;
    const bytes=new Uint8Array(buffer,4+len);if(bytes.length>2097152||bytes[0]!==255||bytes[1]!==216)return null;
    return {header,bytes}
  }catch{return null}
}
export const retryDelay=(attempt:number)=>[400,900,1800,3500,6500][attempt]??null;
export interface Callbacks{status:(phase:Phase,closeCode?:number)=>void;state:(value:BrowserState|null)=>void;frame:(value:Frame)=>void;error:(msg:string)=>void;clipboard:(id:string,text:string|null)=>void}
export class Connection {
  private callbacks:Callbacks;
  private control:WebSocket|null=null; private frames:WebSocket|null=null;
  private generation=-1; private sequence=0; private ticket=0; private attempts=0;private liveSince=0;
  private retry:ReturnType<typeof setTimeout>|undefined;
  private watchdog:ReturnType<typeof setTimeout>|undefined;
  private frameRetry:ReturnType<typeof setTimeout>|undefined;
  private frameWatchdog:ReturnType<typeof setTimeout>|undefined;
  private restartFrames:(()=>void)|null=null;
  state:BrowserState|null=null;
  constructor(cb:Callbacks){this.callbacks=cb}
  private url(path:string){return (location.protocol==='https:'?'wss://':'ws://')+location.host+path}
  private clear(){
    clearTimeout(this.retry);clearTimeout(this.watchdog);clearTimeout(this.frameRetry);clearTimeout(this.frameWatchdog);this.restartFrames=null;
    this.ticket++;this.generation=-1;this.sequence=0;this.state=null;
    for(const s of [this.control,this.frames])if(s){s.onclose=s.onopen=s.onerror=s.onmessage=null;s.close()}
    this.control=this.frames=null;
    this.callbacks.state(null);
  }
  stop(){this.clear()}
  restart(){
    if(this.control?.readyState===1&&this.state&&this.frames?.readyState!==1&&this.restartFrames){this.restartFrames();return}
    this.attempts=0;this.open();
  }
  send(intent:Intent){
    if(!this.control||this.control.readyState!==1||this.generation<0||this.control.bufferedAmount>262144)return false;
    const payload=serializeIntent(intent,this.generation,++this.sequence);if(payload===null)return false;
    this.control.send(payload);return true;
  }
  private open(){
    this.clear();this.liveSince=0;const ticket=this.ticket;const cb=this.callbacks;
    cb.status(this.attempts?'retrying':'connecting');
    const fail=(code=1006)=>{
      if(ticket!==this.ticket)return;this.clear();
      if([1008,4001,4003,4009,4401,4403,4409].includes(code)){cb.status('ended',code);return}
      if(this.liveSince&&Date.now()-this.liveSince>10000)this.attempts=0;
      const delay=retryDelay(this.attempts++);if(delay===null){cb.status('offline');return}
      cb.status('retrying');this.retry=setTimeout(()=>this.open(),delay);
    };
    // The control socket owns the session. A frame channel can be replaced
    // independently without resetting the generation, sequence, state or input.
    const ready=()=>{if(this.frames?.readyState===1&&this.state&&ticket===this.ticket)cb.status('live')};
    let frameAttempts=0;
    const openFrames=()=>{
      if(ticket!==this.ticket||this.control?.readyState!==1||this.frames)return;
      let socket:WebSocket|undefined, openedAt=0;
      const lost=()=>{
        if(ticket!==this.ticket||this.frames!==(socket??null))return;
        clearTimeout(this.frameWatchdog);this.frames=null;
        if(socket){socket.onclose=socket.onopen=socket.onmessage=null;socket.close()}
        if(this.control?.readyState!==1)return; // onclose carries the actual control code
        if(openedAt&&Date.now()-openedAt>10000)frameAttempts=0;
        const delay=retryDelay(frameAttempts++);
        if(delay===null){cb.status('offline');return}
        cb.status('retrying');this.frameRetry=setTimeout(openFrames,delay);
      };
      try{socket=new WebSocket(this.url('/ws/frames?generation='+this.generation))}catch{lost();return}
      this.frames=socket;socket.binaryType='arraybuffer';
      this.frameWatchdog=setTimeout(lost,8000);
      socket.onopen=()=>{clearTimeout(this.frameWatchdog);openedAt=Date.now();ready()};
      socket.onclose=lost;
      socket.onmessage=event=>{
        if(ticket!==this.ticket||socket!==this.frames||!(event.data instanceof ArrayBuffer))return;
        const frame=decodeFrame(event.data);
        if(frame&&acceptsFrame(this.state,frame.header,-1))cb.frame(frame);
      };
    };
    this.restartFrames=()=>{clearTimeout(this.frameRetry);frameAttempts=0;cb.status('retrying');openFrames()};
    this.watchdog=setTimeout(fail,10000);
    try{this.control=new WebSocket(this.url('/ws/control'))}catch{fail();return}
    // Native WebSocket dispatches a CloseEvent after error. Tearing down in
    // onerror would discard the owner's revoked/replaced close reason.
    this.control.onclose=e=>fail(e.code);
    this.control.onmessage=e=>{
      if(ticket!==this.ticket||typeof e.data!=='string'||e.data.length>textWireLimit)return;
      let m;try{m=JSON.parse(e.data)}catch{return}
      if(!m||!safe(m.generation))return;
      if(m.kind==='hello'&&this.generation<0){
        this.generation=m.generation;openFrames();
        return;
      }
      if(m.generation!==this.generation)return;
      if(m.kind==='state'&&Array.isArray(m.tabs)&&m.tabs.length<=8&&safe(m.viewportSeq)&&safe(m.width)&&safe(m.height)&&m.width>0&&m.width<=1440&&m.height>0&&m.height<=900){
        clearTimeout(this.watchdog);if(!this.liveSince)this.liveSince=Date.now();
        this.state=m;cb.state(m);ready();
      }
      if(m.kind==='error')cb.error('Thao tác chưa hoàn tất. Kiểm tra trang rồi thử lại.');
      if(m.kind==='clipboardResult'&&typeof m.reqId==='string'&&(m.text===null||typeof m.text==='string'&&withinTextLimit(m.text)))cb.clipboard(m.reqId,m.text);
    };
  }
}
