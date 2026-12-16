import {useEffect,useLayoutEffect,useRef,useState,type KeyboardEvent} from 'react';
export type MenuItem={label:string;hint?:string;disabled?:boolean;run:()=>void}|'sep';
// Chrome-style context menu for the remote page. Keyboard: arrows/Home/End move, Enter runs, Esc closes.
export default function ContextMenu({x,y,items,close}:{x:number;y:number;items:MenuItem[];close:(restoreFocus:boolean)=>void}){
  const el=useRef<HTMLDivElement>(null);const [pos,setPos]=useState({left:x,top:y});
  const closeRef=useRef(close);closeRef.current=close;
  useLayoutEffect(()=>{
    const m=el.current;if(!m)return;const r=m.getBoundingClientRect();
    setPos({left:x+r.width>innerWidth-4?Math.max(4,x-r.width):x,top:y+r.height>innerHeight-4?Math.max(4,innerHeight-4-r.height):y});
    m.focus({preventScroll:true});
  },[x,y]);
  useEffect(()=>{
    const away=(e:Event)=>{if(!el.current?.contains(e.target as Node))closeRef.current(false)};
    const keys=(e:globalThis.KeyboardEvent)=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closeRef.current(true)}};
    const gone=()=>closeRef.current(false);
    document.addEventListener('pointerdown',away,true);document.addEventListener('wheel',away,{capture:true,passive:true});
    document.addEventListener('keydown',keys,true);window.addEventListener('blur',gone);window.addEventListener('resize',gone);
    return()=>{document.removeEventListener('pointerdown',away,true);document.removeEventListener('wheel',away,{capture:true});
      document.removeEventListener('keydown',keys,true);window.removeEventListener('blur',gone);window.removeEventListener('resize',gone)};
  },[]);
  const move=(e:KeyboardEvent)=>{
    if(!['ArrowDown','ArrowUp','Home','End'].includes(e.key))return;e.preventDefault();
    const list=[...el.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];if(!list.length)return;
    const i=list.indexOf(document.activeElement as HTMLButtonElement);
    const n=e.key==='Home'?0:e.key==='End'?list.length-1:i<0?(e.key==='ArrowDown'?0:list.length-1):(i+(e.key==='ArrowDown'?1:-1)+list.length)%list.length;
    list[n].focus({preventScroll:true});
  };
  return <div className="context-menu" role="menu" tabIndex={-1} ref={el} style={{left:pos.left,top:pos.top}} onKeyDown={move} onContextMenu={e=>e.preventDefault()}>
    {items.map((it,i)=>it==='sep'?<div key={'s'+i} className="cm-sep" role="separator"/>:
      <button key={i} type="button" role="menuitem" disabled={it.disabled} onClick={()=>{const run=it.run;closeRef.current(true);run()}}><span className="cm-label">{it.label}</span>{it.hint&&<span className="cm-hint">{it.hint}</span>}</button>)}
  </div>
}
