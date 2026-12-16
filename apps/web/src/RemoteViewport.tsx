import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {InputBridge,type Intent} from './keyboard';
import {withinTextLimit} from './clipboard';
import {acceptsFrame,imagePoint,type BrowserState,type Frame,type Phase} from './transport';
import {Icon} from './Visual';
type Props={state:BrowserState|null;phase:Phase;subscribe:(f:(frame:Frame)=>void)=>()=>void;input:(s:BrowserState,i:Intent)=>boolean;resize:(w:number,h:number)=>void;copy:()=>void;note:(s:string)=>void;retry:()=>void};
const buttons=['left','middle','right'] as const;
export default function RemoteViewport(props:Props){
  const {state,phase,subscribe}=props;const stateKey=state?[state.generation,state.activeTabId,state.viewportSeq].join(':'):'';
  const box=useRef<HTMLDivElement>(null),canvas=useRef<HTMLCanvasElement>(null),receiver=useRef<HTMLTextAreaElement>(null);
  const current=useRef(props);current.current=props;
  const readyRef=useRef(false),[ready,setReady]=useState(false),[slow,setSlow]=useState(false);
  const [focused,setFocused]=useState(false);const active=state?.tabs.find(t=>t.id===state.activeTabId);
  const bridge=useRef<InputBridge|null>(null);if(!bridge.current)bridge.current=new InputBridge(intent=>{const p=current.current;if(p.state&&readyRef.current)p.input(p.state,intent)});
  const pointer=useRef<{id:number;type:string;x:number;y:number;sx:number;sy:number;drag:boolean;button:string;clicks:number;nx:number;ny:number}|null>(null);
  const pendingMove=useRef<{state:BrowserState;intent:Intent}|null>(null),moveTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const dropMove=()=>{clearTimeout(moveTimer.current);moveTimer.current=undefined;pendingMove.current=null};
  const flushMove=()=>{
    const move=pendingMove.current,p=current.current;dropMove();
    if(move&&p.phase==='live'&&readyRef.current)p.input(move.state,move.intent);
  };
  const lastClick=useRef({t:0,x:0,y:0,button:-1,count:0});
  const release=()=>{
    dropMove();
    const held=pointer.current,s=current.current.state;
    if(held&&held.type!=='touch'&&s)current.current.input(s,{kind:'pointer',action:'up',button:held.button,buttons:0,clickCount:held.clicks,x:held.nx,y:held.ny});
    pointer.current=null;bridge.current?.setFocused(false);setFocused(false);
  };
  useLayoutEffect(()=>{
    dropMove();
    readyRef.current=false;setReady(false);setSlow(false);pointer.current=null;bridge.current?.setFocused(false);receiver.current?.blur();if(receiver.current)receiver.current.value='';
    let closed=false,painted=-1,latest=-1,decoding=false,pending:Frame|null=null;
    const cv=canvas.current;const ctx=cv?.getContext('2d',{alpha:false});if(cv&&ctx)ctx.clearRect(0,0,cv.width,cv.height);
    let stall:ReturnType<typeof setTimeout>|undefined;
    if(stateKey)stall=setTimeout(()=>setSlow(true),4500);
    const paint=async(frame:Frame)=>{
      decoding=true;let bmp:ImageBitmap|undefined;
      try{
        bmp=await createImageBitmap(new Blob([frame.bytes],{type:'image/jpeg'}));
        if(!closed&&cv&&ctx&&acceptsFrame(current.current.state,frame.header,painted)){
          if(cv.width!==frame.header.width)cv.width=frame.header.width;if(cv.height!==frame.header.height)cv.height=frame.header.height;
          ctx.drawImage(bmp,0,0,cv.width,cv.height);painted=frame.header.frameSeq;
          if(!readyRef.current){readyRef.current=true;setReady(true);setSlow(false);clearTimeout(stall)}
        }
      }catch{if(!closed&&!readyRef.current)setSlow(true)}finally{bmp?.close();decoding=false;const next=pending;pending=null;if(!closed&&next)void paint(next)}
    };
    const unsub=subscribe(frame=>{if(closed||!acceptsFrame(current.current.state,frame.header,latest))return;latest=frame.header.frameSeq;if(decoding)pending=frame;else void paint(frame)});
    return()=>{dropMove();clearTimeout(stall);closed=true;pending=null;unsub()};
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
  useEffect(()=>{
    const cv=canvas.current;if(!cv)return;
    const wheel=(e:WheelEvent)=>{const p=current.current,s=p.state;if(p.phase!=='live'||!s||!readyRef.current)return;
      const at=imagePoint(cv.getBoundingClientRect(),s.width,s.height,e.clientX,e.clientY);if(!at)return;e.preventDefault();
      const unit=e.deltaMode===1?16:e.deltaMode===2?s.height:1;
      p.input(s,{kind:'wheel',...at,deltaX:Math.max(-4096,Math.min(4096,e.deltaX*unit)),deltaY:Math.max(-4096,Math.min(4096,e.deltaY*unit))})
    };cv.addEventListener('wheel',wheel,{passive:false});return()=>cv.removeEventListener('wheel',wheel)
  },[]);
  const point=(e:React.PointerEvent<HTMLCanvasElement>,clamp=false)=>state&&ready&&phase==='live'?imagePoint(e.currentTarget.getBoundingClientRect(),state.width,state.height,e.clientX,e.clientY,clamp):null;
  const send=(i:Intent)=>state&&props.input(state,i);
  const focus=()=>{receiver.current?.focus({preventScroll:true})};
  const blank=active?.url==='about:blank'&&!active.loading;
  const retrying=phase==='retrying'||phase==='connecting',down=phase==='offline'||phase==='ended';
  let title='',description='',action='',act=props.retry;
  if(down){title=phase==='ended'?'Phiên này đã dừng':'Đã mất kết nối';description=phase==='ended'?'Phiên đã hết hạn hoặc đang mở ở cửa sổ khác.':'Không có thao tác nào được gửi lại tự động.';action='Kết nối lại'}
  else if(retrying){title=phase==='retrying'?'Đang kết nối lại':'Đang mở trình duyệt';description='Đang chờ kết nối với Chromium.'}
  else if(active?.error){title='Không thể tải trang';description='Trang có thể không cho phép truy cập từ máy chủ này.';action='Thử tải lại';act=()=>{if(active)send({kind:'reload',tabId:active.id})}}
  else if(blank||!active){title='Bạn muốn mở trang nào?';description='Nhập địa chỉ để bắt đầu duyệt trong phiên riêng.';action='Nhập địa chỉ';act=()=>document.querySelector<HTMLInputElement>('input[aria-label="Địa chỉ"]')?.focus()}
  else if(!ready){title=slow?'Chưa nhận được hình ảnh':'Đang nhận hình ảnh';description=slow?'Kết nối điều khiển vẫn mở. Bạn có thể thử kết nối lại.':'Đang chờ khung hình đầu tiên của trang.';if(slow)action='Kết nối lại'}
  return <main className={'workspace '+(focused?'remote-focus':'')}>
    <div className="viewbox" ref={box}>
    <canvas ref={canvas} data-ready={ready} aria-label="Hình ảnh tab hiện hành" onContextMenu={e=>e.preventDefault()}
      onPointerDown={e=>{if(pointer.current||e.button>2||!e.isPrimary)return;const at=point(e);if(!at)return;dropMove();e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId);
        const prev=lastClick.current,now=performance.now(),count=prev.button===e.button&&now-prev.t<480&&Math.hypot(prev.x-e.clientX,prev.y-e.clientY)<6?Math.min(3,prev.count+1):1;
        lastClick.current={t:now,x:e.clientX,y:e.clientY,button:e.button,count};pointer.current={id:e.pointerId,type:e.pointerType,x:e.clientX,y:e.clientY,sx:e.clientX,sy:e.clientY,drag:false,button:buttons[e.button]||'left',clicks:count,nx:at.x,ny:at.y};
        if(e.pointerType!=='touch'){focus();send({kind:'pointer',action:'down',...at,button:buttons[e.button]||'left',buttons:e.buttons&7,clickCount:count})}
      }}
      onPointerMove={e=>{const p=pointer.current,at=point(e,!!p);if(!at||!e.isPrimary||p&&p.id!==e.pointerId)return;
        if(p){p.nx=at.x;p.ny=at.y}if(e.pointerType==='touch'){if(!p)return;const dragging=p.drag||Math.hypot(e.clientX-p.sx,e.clientY-p.sy)>5;if(dragging){p.drag=true;const ratio=state!.width/(Math.min(e.currentTarget.clientWidth/state!.width,e.currentTarget.clientHeight/state!.height)*state!.width);
          send({kind:'wheel',...at,deltaX:(p.x-e.clientX)*ratio,deltaY:(p.y-e.clientY)*ratio});p.x=e.clientX;p.y=e.clientY}return}
        pendingMove.current={state:state!,intent:{kind:'pointer',action:'move',...at,button:'none',buttons:e.buttons&7,clickCount:0}};
        // Timer bounds sends even on a >240 Hz display or batched OS input.
        if(moveTimer.current===undefined)moveTimer.current=setTimeout(flushMove,16);
      }}
      onPointerUp={e=>{const p=pointer.current;if(!p||p.id!==e.pointerId)return;flushMove();const at=point(e,true);if(at&&!(p.type==='touch'&&p.drag)){if(p.type==='touch'){focus();send({kind:'pointer',action:'down',...at,button:'left',buttons:1,clickCount:p.clicks})}
        send({kind:'pointer',action:'up',...at,button:p.button,buttons:0,clickCount:p.clicks})}pointer.current=null}}
      onLostPointerCapture={()=>{if(pointer.current)release()}} onPointerCancel={release} onPointerLeave={()=>{if(!pointer.current)dropMove()}}
    />
    <textarea className="keyboard-receiver" ref={receiver} aria-label="Bàn phím trang từ xa" rows={1} autoComplete="off" autoCorrect="off" spellCheck={false} autoCapitalize="none" disabled={!ready||phase!=='live'} onFocus={()=>{bridge.current?.setFocused(true);setFocused(true)}} onBlur={release}
      onCompositionStart={()=>bridge.current?.startComposition()} onCompositionEnd={e=>{bridge.current?.endComposition(e.data);e.currentTarget.value=''}}
      onInput={e=>{const ev=e.nativeEvent as InputEvent;bridge.current?.input(ev.data??e.currentTarget.value,ev.inputType);if(!ev.isComposing)e.currentTarget.value=''}}
      onKeyDown={e=>{if(e.key==='Escape'&&e.shiftKey){e.preventDefault();e.currentTarget.blur();document.querySelector<HTMLInputElement>('input[aria-label="Địa chỉ"]')?.focus();return}
        if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='c'){e.preventDefault();if(!e.repeat)props.copy();return}
        if(bridge.current?.key(e.nativeEvent,'down'))e.preventDefault()}}
      onKeyUp={e=>{if(bridge.current?.key(e.nativeEvent,'up'))e.preventDefault()}}
      onCopy={e=>{e.preventDefault();props.copy()}} onCut={e=>e.preventDefault()}
      onPaste={e=>{e.preventDefault();const text=e.clipboardData.getData('text/plain');if(!withinTextLimit(text)){props.note('Văn bản vượt giới hạn 64 KiB.');return}bridge.current?.paste(text)}}
    />
    {title&&<div className="view-state"><div className="state-inner"><span className="state-icon"><Icon name={blank?'globe':down?'signal':'screen'} size={28}/></span><small>JARVIS BROWSER</small><h1>{title}</h1><p>{description}</p>{action&&<button className="secondary" onClick={act}>{action}<Icon name="arrow" size={15}/></button>}</div></div>}
    </div><footer className="statusbar"><span><Icon name="shield" size={14}/>Phiên riêng tư</span><span className="interaction-hint"><i/> {focused?'Đang điều khiển · Shift + Esc để thoát':'Bấm vào trang để điều khiển'}</span><span className="size-readout"><Icon name="screen" size={13}/>{state?state.width+' × '+state.height:'···'}</span></footer>
  </main>
}
