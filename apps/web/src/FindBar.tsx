import {useEffect,useRef} from 'react';
import {IconButton} from './Visual';
interface Props{query:string;matches:number;active:number;focusToken:number;setQuery:(q:string)=>void;step:(forward:boolean)=>void;close:()=>void}
// Chrome's find bar: Enter/Shift+Enter step through matches, Esc closes and selects the active match.
export default function FindBar({query,matches,active,focusToken,setQuery,step,close}:Props){
  const input=useRef<HTMLInputElement>(null);
  useEffect(()=>{const i=input.current;if(i){i.focus({preventScroll:true});i.select()}},[focusToken]);
  return <div className="find-bar" role="search" aria-label="Tìm trong trang">
    <input ref={input} type="text" aria-label="Tìm trong trang" placeholder="Tìm trong trang" autoComplete="off" spellCheck={false} value={query} maxLength={300}
      onChange={e=>setQuery(e.target.value)}
      onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();step(!e.shiftKey)}else if(e.key==='Escape'){e.preventDefault();close()}}}/>
    <span className={'find-count'+(query&&!matches?' none':'')} aria-live="polite">{query?active+'/'+matches:''}</span>
    <span className="find-divider"/>
    <IconButton label="Kết quả trước (Shift+Enter)" icon="up" disabled={!matches} onClick={()=>step(false)}/>
    <IconButton label="Kết quả tiếp theo (Enter)" icon="down" disabled={!matches} onClick={()=>step(true)}/>
    <IconButton label="Đóng (Esc)" icon="close" onClick={close}/>
  </div>
}
