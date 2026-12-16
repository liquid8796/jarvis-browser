import {useEffect,useRef,useState} from 'react';
import {Brand,Icon,IconButton} from './Visual';
import type {BrowserState, Phase} from './transport';
import type {Intent} from './keyboard';
export const phaseLabels:Record<Phase,string>={connecting:'Đang kết nối',live:'Đã kết nối',retrying:'Đang kết nối lại',offline:'Ngoại tuyến',ended:'Phiên đã dừng'};
export function parseAddress(input:string){
  const raw=input.trim();if(!raw||/\s/.test(raw)||raw.includes('\\')||raw.startsWith('//'))return null;
  try{const explicit=/^[a-z][\w+.-]*:/i.test(raw)&&!/^([^/:]+\.)+[^/:]+:\d+(\/|$)/i.test(raw);
    const u=new URL(explicit?raw:'https://'+raw);
    if(!['https:','http:'].includes(u.protocol)||u.username||u.password||!u.hostname.includes('.')&&!u.hostname.includes(':')||u.port&&u.port!=='80'&&u.port!=='443')return null;
    return u.href;
  }catch{return null}
}
const HEADER_KEY='jarvis-browser.header';
export const readHeaderCollapsed=()=>{try{return localStorage.getItem(HEADER_KEY)==='collapsed'}catch{return false}};
interface Props{state:BrowserState|null;phase:Phase;command:(i:Intent)=>boolean;copy:()=>void;paste:()=>void;logout:()=>void;addressFocus:()=>void;notify:(m:string)=>void;
  zoom:(action:'in'|'out'|'reset')=>void;fullscreen:boolean;toggleFullscreen:()=>void}
export default function BrowserChrome({state,phase,command,copy,paste,logout,addressFocus,notify,zoom,fullscreen,toggleFullscreen}:Props){
  const active=state?.tabs.find(t=>t.id===state.activeTabId), committed=active?.url==='about:blank'?'':active?.url||'';
  const [draft,setDraft]=useState(committed),[editing,setEditing]=useState(false),[menu,setMenu]=useState(false);
  const [collapsed,setCollapsed]=useState(readHeaderCollapsed);
  const address=useRef<HTMLInputElement>(null),menuRoot=useRef<HTMLDivElement>(null),zoomRoot=useRef<HTMLDivElement>(null);
  useEffect(()=>{if(!editing)setDraft(committed)},[committed,editing]);useEffect(()=>{setEditing(false);setDraft(committed)},[active?.id]);
  useEffect(()=>{if(!menu)return;const away=(e:PointerEvent)=>{if(!menuRoot.current?.contains(e.target as Node))setMenu(false)};const escape=(e:KeyboardEvent)=>{if(e.key==='Escape')setMenu(false)};document.addEventListener('pointerdown',away);document.addEventListener('keydown',escape);return()=>{document.removeEventListener('pointerdown',away);document.removeEventListener('keydown',escape)}},[menu]);
  // Chrome shows its zoom bubble for a moment whenever the level changes; a click on the icon keeps it open.
  const level=active?.zoom??1,[bubble,setBubble]=useState<'auto'|'pinned'|null>(null),seen=useRef({tab:active?.id,level});
  useEffect(()=>{const prev=seen.current;seen.current={tab:active?.id,level};if(prev.tab!==active?.id||prev.level===level)return;
    setBubble(b=>b==='pinned'?b:'auto');},[level,active?.id]);
  useEffect(()=>{if(bubble!=='auto')return;const t=setTimeout(()=>setBubble(null),1800);return()=>clearTimeout(t)},[bubble,level]);
  useEffect(()=>{if(!bubble)return;const away=(e:PointerEvent)=>{if(!zoomRoot.current?.contains(e.target as Node))setBubble(null)};document.addEventListener('pointerdown',away);return()=>document.removeEventListener('pointerdown',away)},[bubble]);
  const toggleHeader=()=>{setCollapsed(c=>{const next=!c;try{localStorage.setItem(HEADER_KEY,next?'collapsed':'expanded')}catch{/* private mode */}return next})};
  const live=phase==='live', nav=(kind:string)=>{if(active)command({kind,tabId:active.id})};
  const percent=Math.round(level*100)+'%';
  const session=<div className="mast-end"><span className={'status '+phase} title={phaseLabels[phase]}><i/><span className="status-label">{phaseLabels[phase]}</span></span>
    <IconButton label={collapsed?'Mở rộng thanh tiêu đề':'Thu gọn thanh tiêu đề'} icon={collapsed?'down':'up'} onClick={toggleHeader}/>
    <div className="menuanchor" ref={menuRoot}><button className="icon-button menu-button" aria-label="Tùy chọn phiên" title="Tùy chọn phiên" aria-expanded={menu} onClick={()=>setMenu(!menu)}><Icon name="more"/></button>{menu&&<div className="menu-panel"><small>PHIÊN TRÌNH DUYỆT</small>
      <button disabled={!live||!active} onClick={()=>{setMenu(false);copy()}}><Icon name="copy"/>Sao chép lựa chọn</button><button disabled={!live||!active} onClick={()=>{setMenu(false);paste()}}><Icon name="paste"/>Dán văn bản</button><hr/>
      <button disabled={!live||!active} onClick={()=>{setMenu(false);zoom('in')}}><Icon name="zoomIn"/>Phóng to<kbd>Ctrl +</kbd></button><button disabled={!live||!active} onClick={()=>{setMenu(false);zoom('out')}}><Icon name="zoomOut"/>Thu nhỏ<kbd>Ctrl −</kbd></button><hr/>
      <button onClick={()=>{setMenu(false);toggleFullscreen()}}><Icon name={fullscreen?'exitFullscreen':'fullscreen'}/>{fullscreen?'Thoát toàn màn hình':'Toàn màn hình'}</button>
      <button onClick={()=>{setMenu(false);toggleHeader()}}><Icon name={collapsed?'down':'up'}/>{collapsed?'Mở rộng thanh tiêu đề':'Thu gọn thanh tiêu đề'}</button><hr/>
      <button onClick={()=>{setMenu(false);logout()}}><Icon name="logout"/>Đăng xuất</button></div>}</div></div>;
  return <>{!collapsed&&<header className="mast"><Brand/><span className="mast-divider"/><span className="mast-label">Không gian riêng</span>{session}</header>}
  <div className={'browser-chrome'+(collapsed?' compact':'')}><div className="tabs" onDoubleClick={e=>{if(e.target===e.currentTarget&&live&&(state?.tabs.length||0)<8)command({kind:'tab.new'})}}>
    <div role="tablist" aria-label="Các tab" className="tablist" onDoubleClick={e=>{if(e.target===e.currentTarget&&live&&(state?.tabs.length||0)<8)command({kind:'tab.new'})}}>{state?.tabs.map((t,index)=><div className={'tab-wrap '+(t.id===active?.id?'selected':'')} key={t.id}
      onAuxClick={e=>{if(e.button===1&&live){e.preventDefault();command({kind:'tab.close',tabId:t.id})}}} onMouseDown={e=>{if(e.button===1)e.preventDefault()}}>
      <button role="tab" aria-selected={t.id===active?.id} disabled={!live} title={t.title||t.url||'Tab mới'} onClick={()=>command({kind:'tab.activate',tabId:t.id})}><Icon name={t.loading?'reload':'globe'} size={14}/><span>{t.title||'Tab '+(index+1)}</span></button><button className="close-tab" disabled={!live} title="Đóng tab (Ctrl+W)" aria-label={'Đóng tab '+(t.title||index+1)} onClick={()=>command({kind:'tab.close',tabId:t.id})}><Icon name="close" size={13}/></button></div>)}</div>
    <IconButton label="Tab mới" hint="Ctrl+T" icon="plus" disabled={!live||(state?.tabs.length||0)>=8} onClick={()=>command({kind:'tab.new'})}/>
    {collapsed&&<><span className="tabs-gap"/>{session}</>}</div>
  <div className="toolbar"><div className="navigation"><IconButton label="Quay lại" hint="Alt+←" icon="back" disabled={!live||!active?.canBack} onClick={()=>nav('back')}/><IconButton label="Tiến tới" hint="Alt+→" icon="forward" disabled={!live||!active?.canForward} onClick={()=>nav('forward')}/><IconButton label="Tải lại" hint="F5" icon="reload" disabled={!live||!active} onClick={()=>nav('reload')}/></div>
    <form className="location" onSubmit={e=>{e.preventDefault();const url=parseAddress(draft);if(!url){notify('Nhập tên miền hoặc địa chỉ HTTP(S) hợp lệ.');address.current?.focus();return}if(active&&command({kind:'navigate',url,tabId:active.id})){setEditing(false);address.current?.blur();setDraft(committed)}}}><Icon name="globe" size={16}/><input ref={address} type="text" aria-label="Địa chỉ" autoCapitalize="none" autoComplete="off" spellCheck={false} inputMode="url" disabled={!live||!active} value={draft} placeholder="Nhập địa chỉ trang web" onFocus={e=>{addressFocus();setEditing(true);e.currentTarget.select()}} onChange={e=>setDraft(e.target.value)} onBlur={()=>setEditing(false)} onKeyDown={e=>{if(e.key==='Escape'){e.currentTarget.blur();setDraft(committed)}}}/>
      {level!==1&&active&&<div className="zoom-anchor" ref={zoomRoot}><button type="button" className="zoom-chip" aria-label={'Thu phóng: '+percent} title={'Thu phóng: '+percent} aria-expanded={!!bubble} onClick={()=>setBubble(b=>b==='pinned'?null:'pinned')}><Icon name={level>1?'zoomIn':'zoomOut'} size={16}/></button>
        {bubble&&<div className="zoom-bubble" role="dialog" aria-label="Thu phóng" onPointerEnter={()=>setBubble('pinned')}><span>Thu phóng: <b>{percent}</b></span><IconButton label="Thu nhỏ" hint="Ctrl −" icon="zoomOut" disabled={!live} onClick={()=>zoom('out')}/><IconButton label="Phóng to" hint="Ctrl +" icon="zoomIn" disabled={!live} onClick={()=>zoom('in')}/><button type="button" className="secondary" disabled={!live} onClick={()=>zoom('reset')}>Đặt lại</button></div>}</div>}
      <button type="submit" className="go" aria-label="Đi tới địa chỉ" disabled={!live||!active}><Icon name="arrow" size={16}/></button></form><div className="clip-actions"><IconButton label="Sao chép từ trang" icon="copy" disabled={!live||!active} onClick={copy}/><IconButton label="Dán vào trang" icon="paste" disabled={!live||!active} onClick={paste}/></div></div></div></>
}
