import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {InputBridge,localShortcut,modifierMask,shortcutCode,type Intent,type LocalCommand,type UiCommand} from './keyboard';
import {clipboardImage,withinTextLimit} from './clipboard';
import {acceptsFrame,imagePoint,type BrowserState,type Frame,type Phase} from './transport';
import {Icon} from './Visual';
export interface ViewportApi{toClient:(x:number,y:number)=>{x:number;y:number}|null;focus:()=>void}
type Props={state:BrowserState|null;phase:Phase;subscribe:(f:(frame:Frame)=>void)=>()=>void;input:(s:BrowserState,i:Intent)=>boolean;resize:(w:number,h:number)=>void;copy:()=>void;pasteImage:(image:Blob)=>void;note:(s:string)=>void;retry:()=>void;
  ack:(frameSeq:number)=>void;local:(command:LocalCommand|UiCommand)=>void;findShortcut:()=>void;contextPoint:(x:number,y:number)=>void;cursor:string;hover:string;expose:(api:ViewportApi|null)=>void};
const buttons=['left','middle','right'] as const;
const nextFrame=()=>new Promise<void>(r=>requestAnimationFrame(()=>r()));
export default function RemoteViewport(props:Props){
  const {state,phase,subscribe}=props;const stateKey=state?[state.generation,state.activeTabId,state.viewportSeq].join(':'):'';
  const box=useRef<HTMLDivElement>(null),canvas=useRef<HTMLCanvasElement>(null),receiver=useRef<HTMLTextAreaElement>(null);
  const current=useRef(props);current.current=props;
  const readyRef=useRef(false),[ready,setReady]=useState(false),[slow,setSlow]=useState(false);
  // A page being replaced keeps showing until the next one paints, as in Chrome; another tab starts blank.
  const [held,setHeld]=useState(false),shownTab=useRef<string|null>(null);
  const [focused,setFocused]=useState(false);const active=state?.tabs.find(t=>t.id===state.activeTabId);
  const plainPaste=useRef(false);
  const bridge=useRef<InputBridge|null>(null);if(!bridge.current)bridge.current=new InputBridge(intent=>{const p=current.current;if(p.state&&readyRef.current)p.input(p.state,intent)});
  const pointer=useRef<{id:number;type:string;x:number;y:number;sx:number;sy:number;drag:boolean;button:string;clicks:number;nx:number;ny:number}|null>(null);
  const pendingMove=useRef<{state:BrowserState;intent:Intent}|null>(null),moveTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const dropMove=()=>{clearTimeout(moveTimer.current);moveTimer.current=undefined;pendingMove.current=null};
  const flushMove=()=>{
    const move=pendingMove.current,p=current.current;dropMove();
    if(move&&p.phase==='live'&&readyRef.current)p.input(move.state,move.intent);
  };
  // Wheel deltas are summed over the same 16 ms window, so long pages scroll the full distance.
  const pendingWheel=useRef<{state:BrowserState;x:number;y:number;deltaX:number;deltaY:number;modifiers:number}|null>(null),wheelTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const flushWheel=()=>{clearTimeout(wheelTimer.current);wheelTimer.current=undefined;const w=pendingWheel.current,p=current.current;pendingWheel.current=null;
    if(w&&p.phase==='live'&&readyRef.current)p.input(w.state,{kind:'wheel',x:w.x,y:w.y,deltaX:w.deltaX,deltaY:w.deltaY,modifiers:w.modifiers})};
  const clearWheel=()=>{clearTimeout(wheelTimer.current);wheelTimer.current=undefined;pendingWheel.current=null};
  const lastClick=useRef({t:0,x:0,y:0,button:-1,count:0});
  const release=()=>{
    dropMove();clearWheel();
    const held=pointer.current,s=current.current.state;
    if(held&&held.type!=='touch'&&s)current.current.input(s,{kind:'pointer',action:'up',button:held.button,buttons:0,clickCount:held.clicks,x:held.nx,y:held.ny,modifiers:0});
    pointer.current=null;bridge.current?.setFocused(false);setFocused(false);
  };
  useLayoutEffect(()=>{
    dropMove();clearWheel();
    readyRef.current=false;setReady(false);setSlow(false);pointer.current=null;bridge.current?.setFocused(false);receiver.current?.blur();if(receiver.current)receiver.current.value='';
    let closed=false,painted=-1,latest=-1,decoding=false,pending:Frame|null=null;
    const cv=canvas.current;const ctx=cv?.getContext('2d',{alpha:false});
    const tab=current.current.state?.activeTabId??null;
    if(tab!==shownTab.current||!stateKey){shownTab.current=tab;setHeld(false);if(cv&&ctx)ctx.clearRect(0,0,cv.width,cv.height);}
    const ack=(f:Frame)=>current.current.ack(f.header.frameSeq);
    let stall:ReturnType<typeof setTimeout>|undefined;
    if(stateKey)stall=setTimeout(()=>setSlow(true),4500);
    // Decode off the main thread, draw on the next display frame, then acknowledge: a hidden owner tab
    // stops acknowledging and the gateway stops sending instead of queuing video.
    const paint=async(frame:Frame)=>{
      decoding=true;let bmp:ImageBitmap|undefined;
      try{
        bmp=await createImageBitmap(new Blob([frame.bytes],{type:'image/jpeg'}));
        await nextFrame();
        if(!closed&&cv&&ctx&&acceptsFrame(current.current.state,frame.header,painted)){
          if(cv.width!==frame.header.width)cv.width=frame.header.width;if(cv.height!==frame.header.height)cv.height=frame.header.height;
          ctx.drawImage(bmp,0,0,cv.width,cv.height);painted=frame.header.frameSeq;
          if(!readyRef.current){readyRef.current=true;setReady(true);setHeld(true);setSlow(false);clearTimeout(stall)}
        }
      }catch{if(!closed&&!readyRef.current)setSlow(true)}finally{bmp?.close();ack(frame);decoding=false;const next=pending;pending=null;if(!closed&&next)void paint(next)}
    };
    const unsub=subscribe(frame=>{
      if(closed||!acceptsFrame(current.current.state,frame.header,latest)){ack(frame);return}
      // A frame replaced before it was drawn is not acknowledged: acks are cumulative, so the next painted frame
      // covers it, and a hidden owner tab (no animation frames) really does stop the stream.
      latest=frame.header.frameSeq;if(decoding)pending=frame;else void paint(frame)});
    return()=>{dropMove();clearWheel();clearTimeout(stall);closed=true;if(pending)ack(pending);pending=null;unsub()};
  },[stateKey,subscribe]);
  useLayoutEffect(()=>{if(phase!=='live')release()},[phase]);
  useEffect(()=>{
    const el=box.current;if(!el||!state?.generation&&state?.generation!==0||phase!=='live')return;
    let timer:ReturnType<typeof setTimeout>,sent='';
    const ob=new ResizeObserver(()=>{clearTimeout(timer);timer=setTimeout(()=>{const r=el.getBoundingClientRect(),scale=Math.min(1,1440/Math.max(r.width,1),900/Math.max(r.height,1));
      const w=Math.max(320,Math.floor(r.width*scale)),h=Math.max(200,Math.floor(r.height*scale)),key=w+'x'+h,s=current.current.state;
      if(key!==sent&&s&&(s.width!==w||s.height!==h)){sent=key;current.current.resize(w,h)}
    },120)});ob.observe(el);return()=>{ob.disconnect();clearTimeout(timer)}
  },[phase,state?.generation]);
  useEffect(()=>{const blur=()=>{if(document.activeElement===receiver.current)receiver.current?.blur();release()};window.addEventListener('blur',blur);return()=>window.removeEventListener('blur',blur)},[]);
  // While the remote page has the keyboard, Ctrl+W or Alt+F4 would close Jarvis itself: ask first.
  useEffect(()=>{if(!focused)return;const guard=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue=''};window.addEventListener('beforeunload',guard);return()=>window.removeEventListener('beforeunload',guard)},[focused]);
  useEffect(()=>{
    const cv=canvas.current;if(!cv)return;
    const wheel=(e:WheelEvent)=>{const p=current.current,s=p.state;if(p.phase!=='live'||!s||!readyRef.current)return;
      const at=imagePoint(cv.getBoundingClientRect(),s.width,s.height,e.clientX,e.clientY);if(!at)return;e.preventDefault();
      // Ctrl+wheel goes to the page first; the worker zooms like Chrome when the page does not use it.
      const unit=e.deltaMode===1?16:e.deltaMode===2?s.height:1,clamp=(v:number)=>Math.max(-4096,Math.min(4096,v)),modifiers=modifierMask(e);
      const queued=pendingWheel.current;if(queued&&(queued.state!==s||queued.modifiers!==modifiers))flushWheel();
      const w=pendingWheel.current??(pendingWheel.current={state:s,...at,deltaX:0,deltaY:0,modifiers});
      w.x=at.x;w.y=at.y;w.deltaX=clamp(w.deltaX+e.deltaX*unit);w.deltaY=clamp(w.deltaY+e.deltaY*unit);
      if(Math.abs(w.deltaX)>=4096||Math.abs(w.deltaY)>=4096)flushWheel();
      else if(wheelTimer.current===undefined)wheelTimer.current=setTimeout(flushWheel,16);
    };cv.addEventListener('wheel',wheel,{passive:false});return()=>{cv.removeEventListener('wheel',wheel);clearWheel()}
  },[]);
  const focus=()=>{receiver.current?.focus({preventScroll:true})};
  useEffect(()=>{
    current.current.expose({focus,toClient:(x,y)=>{const cv=canvas.current,s=current.current.state;if(!cv||!s||x<0||y<0)return null;
      const r=cv.getBoundingClientRect(),scale=Math.min(r.width/s.width,r.height/s.height);if(!(scale>0))return null;
      return {x:r.left+(r.width-s.width*scale)/2+x*s.width*scale,y:r.top+(r.height-s.height*scale)/2+y*s.height*scale}}});
    return()=>current.current.expose(null);
  },[]);
  const point=(e:React.PointerEvent<HTMLCanvasElement>,clamp=false)=>state&&ready&&phase==='live'?imagePoint(e.currentTarget.getBoundingClientRect(),state.width,state.height,e.clientX,e.clientY,clamp):null;
  const send=(i:Intent)=>state&&props.input(state,i);
  const blank=active?.url==='about:blank'&&!active.loading;
  const retrying=phase==='retrying'||phase==='connecting',down=phase==='offline'||phase==='ended';
  let title='',description='',action='',act=props.retry;
  if(down){title=phase==='ended'?'Phiên này đã dừng':'Đã mất kết nối';description=phase==='ended'?'Phiên đã hết hạn hoặc đang mở ở cửa sổ khác.':'Không có thao tác nào được gửi lại tự động.';action='Kết nối lại'}
  else if(retrying){title=phase==='retrying'?'Đang kết nối lại':'Đang mở trình duyệt';description='Đang chờ kết nối với Chromium.'}
  else if(active?.error){title='Không thể tải trang';description='Trang có thể không cho phép truy cập từ máy chủ này.';action='Thử tải lại';act=()=>{if(active)send({kind:'reload',tabId:active.id})}}
  else if(blank||!active){title='Bạn muốn mở trang nào?';description='Nhập địa chỉ để bắt đầu duyệt trong phiên riêng.';action='Nhập địa chỉ';act=()=>document.querySelector<HTMLInputElement>('input[aria-label="Địa chỉ"]')?.focus()}
  else if(!ready&&(!held||slow)){title=slow?'Chưa nhận được hình ảnh':'Đang nhận hình ảnh';description=slow?'Kết nối điều khiển vẫn mở. Bạn có thể thử kết nối lại.':'Đang chờ khung hình đầu tiên của trang.';if(slow)action='Kết nối lại'}
  const loading=!!active?.loading&&phase==='live'&&!title;
  return <main className={'workspace '+(focused?'remote-focus':'')}>
    <div className="viewbox" ref={box}>
    {loading&&<div className="load-bar" role="progressbar" aria-label="Đang tải trang"><i/></div>}
    <canvas ref={canvas} data-ready={ready} aria-label="Hình ảnh tab hiện hành" style={{cursor:ready&&phase==='live'?props.cursor:undefined}}
      onContextMenu={e=>e.preventDefault()} onMouseDown={e=>{if(e.button===1||e.button>2)e.preventDefault()}}
      // The mouse's Back/Forward buttons navigate the remote tab, as in Chrome, instead of leaving the Jarvis page.
      onMouseUp={e=>{if(e.button===3||e.button===4){e.preventDefault();props.local(e.button===3?'back':'forward')}}}
      onPointerDown={e=>{if(pointer.current||e.button>2||!e.isPrimary)return;const at=point(e);if(!at)return;dropMove();flushWheel();e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId);
        const prev=lastClick.current,now=performance.now(),count=prev.button===e.button&&now-prev.t<480&&Math.hypot(prev.x-e.clientX,prev.y-e.clientY)<6?Math.min(3,prev.count+1):1;
        lastClick.current={t:now,x:e.clientX,y:e.clientY,button:e.button,count};pointer.current={id:e.pointerId,type:e.pointerType,x:e.clientX,y:e.clientY,sx:e.clientX,sy:e.clientY,drag:false,button:buttons[e.button]||'left',clicks:count,nx:at.x,ny:at.y};
        if(e.button===2)props.contextPoint(e.clientX,e.clientY);
        if(e.pointerType!=='touch'){focus();send({kind:'pointer',action:'down',...at,button:buttons[e.button]||'left',buttons:e.buttons&7,clickCount:count,modifiers:modifierMask(e)})}
      }}
      onPointerMove={e=>{const p=pointer.current,at=point(e,!!p);if(!at||!e.isPrimary||p&&p.id!==e.pointerId)return;
        if(p){p.nx=at.x;p.ny=at.y}if(e.pointerType==='touch'){if(!p)return;const dragging=p.drag||Math.hypot(e.clientX-p.sx,e.clientY-p.sy)>5;if(dragging){p.drag=true;const ratio=state!.width/(Math.min(e.currentTarget.clientWidth/state!.width,e.currentTarget.clientHeight/state!.height)*state!.width);
          send({kind:'wheel',...at,deltaX:(p.x-e.clientX)*ratio,deltaY:(p.y-e.clientY)*ratio});p.x=e.clientX;p.y=e.clientY}return}
        pendingMove.current={state:state!,intent:{kind:'pointer',action:'move',...at,button:'none',buttons:e.buttons&7,clickCount:0,modifiers:modifierMask(e)}};
        // Timer bounds sends even on a >240 Hz display or batched OS input.
        if(moveTimer.current===undefined)moveTimer.current=setTimeout(flushMove,16);
      }}
      onPointerUp={e=>{const p=pointer.current;if(!p||p.id!==e.pointerId)return;flushMove();const at=point(e,true);if(at&&!(p.type==='touch'&&p.drag)){if(p.type==='touch'){focus();send({kind:'pointer',action:'down',...at,button:'left',buttons:1,clickCount:p.clicks,modifiers:0})}
        send({kind:'pointer',action:'up',...at,button:p.button,buttons:0,clickCount:p.clicks,modifiers:modifierMask(e)})}pointer.current=null}}
      onLostPointerCapture={()=>{if(pointer.current)release()}} onPointerCancel={release} onPointerLeave={()=>{if(!pointer.current)dropMove()}}
    />
    <textarea className="keyboard-receiver" ref={receiver} aria-label="Bàn phím trang từ xa" rows={1} autoComplete="off" autoCorrect="off" spellCheck={false} autoCapitalize="none" disabled={!ready||phase!=='live'} onFocus={()=>{bridge.current?.setFocused(true);setFocused(true)}} onBlur={release}
      onCompositionStart={()=>bridge.current?.startComposition()} onCompositionEnd={e=>{bridge.current?.endComposition(e.data);e.currentTarget.value=''}}
      onInput={e=>{const ev=e.nativeEvent as InputEvent;bridge.current?.input(ev.data??e.currentTarget.value,ev.inputType);if(!ev.isComposing)e.currentTarget.value=''}}
      onKeyDown={e=>{if(e.key==='Escape'&&e.shiftKey){e.preventDefault();e.currentTarget.blur();document.querySelector<HTMLInputElement>('input[aria-label="Địa chỉ"]')?.focus();return}
        const local=localShortcut(e.nativeEvent);
        if(local){
          // Native paste keeps the browser's own paste event (text and images); F11 and the like stay local.
          if(local==='paste'||local==='paste-plain'){plainPaste.current=local==='paste-plain';return}
          if(local==='browser')return;
          e.preventDefault();if(!e.repeat||local.startsWith('zoom'))props.local(local);return}
        // Ctrl+F opens the find bar at once; it closes again if the page turns out to handle Ctrl+F itself.
        if((e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey&&shortcutCode(e.key,e.code)==='KeyF'&&!e.repeat)props.findShortcut();
        if(bridge.current?.key(e.nativeEvent,'down'))e.preventDefault()}}
      onKeyUp={e=>{if(bridge.current?.key(e.nativeEvent,'up'))e.preventDefault()}}
      onCopy={e=>{e.preventDefault();props.copy()}} onCut={e=>{e.preventDefault();props.local('cut')}}
      onPaste={e=>{e.preventDefault();const plain=plainPaste.current;plainPaste.current=false;const text=e.clipboardData.getData('text/plain');
        // Screenshots and copied images arrive as files; text keeps priority when both are present.
        if(!text){const image=clipboardImage(e.clipboardData);if(image){props.pasteImage(image);return}}
        if(!withinTextLimit(text)){props.note('Văn bản vượt giới hạn 64 KiB.');return}bridge.current?.paste(text,plain)}}
    />
    {props.hover&&ready&&<div className="link-bubble" role="status">{props.hover}</div>}
    {title&&<div className="view-state"><div className="state-inner"><span className="state-icon"><Icon name={blank?'globe':down?'signal':'screen'} size={28}/></span><small>JARVIS BROWSER</small><h1>{title}</h1><p>{description}</p>{action&&<button className="secondary" onClick={act}>{action}<Icon name="arrow" size={15}/></button>}</div></div>}
    </div><footer className="statusbar"><span><Icon name="shield" size={14}/>Phiên riêng tư</span><span className="interaction-hint"><i/> {focused?'Đang điều khiển · Shift + Esc để thoát':'Bấm vào trang để điều khiển'}</span><span className="size-readout"><Icon name="screen" size={13}/>{state?state.width+' × '+state.height:'···'}</span>{active?.zoom&&active.zoom!==1?<span className="zoom-readout">{Math.round(active.zoom*100)}%</span>:null}</footer>
  </main>
}
