import { useCallback,useEffect,useLayoutEffect,useRef,useState,type FormEvent,type ReactNode } from 'react';
import BrowserChrome from './BrowserChrome';
import RemoteViewport,{type ViewportApi} from './RemoteViewport';
import ContextMenu,{type MenuItem} from './ContextMenu';
import FindBar from './FindBar';
import {Brand,Icon,Orbital} from './Visual';
import {Connection,type BrowserState,type Frame,type MenuInfo,type PageEvent,type Phase} from './transport';
import {browserWriter,copyFromGesture,ImageTooLarge,toPng,withinTextLimit} from './clipboard';
import {uiShortcut,type Intent,type LocalCommand,type UiCommand} from './keyboard';
const scope=(s:BrowserState|null)=>s?[s.generation,s.activeTabId,s.viewportSeq].join(':'):'';
const req=(path:string,body?:Record<string,unknown>)=>fetch('/api/'+path,{method:body?'POST':'GET',credentials:'same-origin',cache:'no-store',redirect:'error',...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
function Login({enter}: {enter:()=>void}){
  const [busy,setBusy]=useState(false),[show,setShow]=useState(false),[error,setError]=useState('');const field=useRef<HTMLInputElement>(null);
  async function submit(e:FormEvent){e.preventDefault();if(!field.current||busy)return;setBusy(true);setError('');
    try{const res=await req('login',{password:field.current.value});if(res.ok&&(await res.json()).authenticated){field.current.value='';enter();return}
      setError(res.status===429?'Đã thử quá nhiều lần. Vui lòng đợi rồi thử lại.':res.status===401?'Mật khẩu chưa đúng. Hãy thử lại.':'Không thể mở phiên. Vui lòng thử lại.')
    }catch{setError('Không thể kết nối máy chủ. Hãy kiểm tra mạng.')}finally{setBusy(false);field.current?.focus()}}
  return <div className="entry"><header className="entry-head"><Brand/><span className="edition">PRIVATE EDITION <i>/</i> 01</span></header>
  <main className="entry-grid"><section className="login-panel"><div className="eyebrow"><i/> QUYỀN TRUY CẬP RIÊNG</div><h1>Mở phiên duyệt.</h1><p className="lead">Đăng nhập để điều khiển trình duyệt Chromium trên máy chủ của bạn.</p>
  <form onSubmit={submit}><label htmlFor="owner-password">Mật khẩu</label><div className="pass-field"><Icon name="key" size={18}/><input id="owner-password" type={show?'text':'password'} ref={field} required autoComplete="current-password" placeholder="Nhập mật khẩu chủ sở hữu" aria-describedby={error?'login-error':undefined}/><button type="button" aria-label={show?'Ẩn mật khẩu':'Hiện mật khẩu'} onClick={()=>setShow(!show)}><Icon name={show?'hide':'eye'} size={17}/></button></div>{error&&<p className="form-error" id="login-error" role="alert">{error}</p>}<button className="primary" disabled={busy}>{busy?'Đang mở phiên…':'Mở trình duyệt'}<Icon name="arrow"/></button></form><div className="login-foot"><Icon name="shield" size={16}/>Chỉ dành cho chủ sở hữu</div></section>
  <aside className="relay" aria-label="Mô hình kết nối"><div className="relay-label"><span><i/> JARVIS NETWORK</span><span>NODE / 01</span></div><Orbital/><div className="relay-copy"><span className="eyebrow">REMOTE CHROMIUM</span><h2>Một phiên riêng.</h2><p>Trang web chạy trên máy chủ. Thiết bị của bạn nhận hình ảnh và gửi thao tác điều khiển.</p></div><div className="relay-line"><span/> <b/> <span/></div></aside></main>
  <footer className="entry-foot"><span>JARVIS / BROWSER</span><span>OWNER ACCESS</span></footer></div>
}
function Modal({title,close,children}:{title:string;close:()=>void;children:ReactNode}){
  const el=useRef<HTMLDialogElement>(null);useEffect(()=>{const d=el.current;if(!d)return;d.showModal();return()=>d.close()},[]);
  return <dialog ref={el} aria-labelledby="modal-title" onCancel={e=>{e.preventDefault();close()}}><div className="modal-head"><small>PHIÊN TRÌNH DUYỆT</small><button type="button" className="icon-button" aria-label="Đóng hộp thoại" onClick={close}><Icon name="close" size={16}/></button></div><h2 id="modal-title">{title}</h2>{children}</dialog>
}
type Manual={mode:'copy'|'paste';text:string;scope:string};
type FindState={query:string;matches:number;active:number;focus:number;tab:string;optimistic:boolean};
type MenuState={x:number;y:number;info:MenuInfo;scope:string};
const CURSORS=new Set(['default','pointer','text','vertical-text','wait','progress','crosshair','move','not-allowed','no-drop','grab','grabbing','help','cell','copy','alias','context-menu','all-scroll','col-resize','row-resize','n-resize','e-resize','s-resize','w-resize','ne-resize','nw-resize','se-resize','sw-resize','ew-resize','ns-resize','nesw-resize','nwse-resize','zoom-in','zoom-out','none']);
const short=(s:string,n:number)=>s.length>n?s.slice(0,n-1)+'…':s;
// Prints what the tab shows right now (the page itself never reaches this device).
async function printView(){
  const cv=document.querySelector<HTMLCanvasElement>('.viewbox canvas');if(!cv?.width)return false;
  const blob=await new Promise<Blob|null>(r=>cv.toBlob(r,'image/png'));if(!blob)return false;
  const url=URL.createObjectURL(blob),sheet=document.createElement('div'),img=new Image();
  sheet.className='print-sheet';img.alt='';img.src=url;sheet.append(img);document.body.append(sheet);
  await img.decode().catch(()=>{});
  const done=()=>{sheet.remove();URL.revokeObjectURL(url);window.removeEventListener('afterprint',done)};
  window.addEventListener('afterprint',done);window.print();return true;
}
function Workspace({leave}: {leave:()=>void}){
  const conn=useRef<Connection|null>(null),consumer=useRef<((f:Frame)=>void)|null>(null),latest=useRef<Frame|null>(null);
  const [state,setState]=useState<BrowserState|null>(null),[phase,setPhase]=useState<Phase>('connecting'),[toast,setToast]=useState('');
  const [manual,setManual]=useState<Manual|null>(null),[reply,setReply]=useState('');
  const [menu,setMenu]=useState<MenuState|null>(null),[find,setFind]=useState<FindState|null>(null);
  const [pointerUi,setPointerUi]=useState({cursor:'default',hover:''}),[fullscreen,setFullscreen]=useState(()=>!!document.fullscreenElement);
  const [logoutError,setLogoutError]=useState(false);const epoch=useRef(0),noticeTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),imageBusy=useRef(false);
  const wait=useRef(new Map<string,(v:string|null)=>void>());
  const viewport=useRef<ViewportApi|null>(null),contextPoint=useRef<{x:number;y:number}|null>(null),findTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const stateRef=useRef(state);stateRef.current=state;const findRef=useRef(find);findRef.current=find;
  const cancelClip=useCallback(()=>{epoch.current++;for(const resolve of wait.current.values())resolve(null);wait.current.clear();setManual(null)},[]);
  const note=useCallback((value:string)=>{clearTimeout(noticeTimer.current);setToast(value);noticeTimer.current=setTimeout(()=>setToast(''),4500)},[]);
  const pageEvent=useRef<(e:PageEvent)=>void>(()=>{});
  useEffect(()=>{let lastScope='',lastTab:string|null=null;const c=new Connection({status:(phase,code)=>{setPhase(phase);if(code===4401||code===4001)leave()},state:s=>{const k=scope(s);if(k!==lastScope){latest.current=null;cancelClip();setReply('');setMenu(null);lastScope=k}
      const tab=s?.activeTabId??null;if(tab!==lastTab){lastTab=tab;setFind(null);setPointerUi({cursor:'default',hover:''})}setState(s)},
    frame:f=>{latest.current=f;if(consumer.current)consumer.current(f);else c.ackFrame(f.header.frameSeq)},error:note,clipboard:(id,v)=>{const done=wait.current.get(id);if(done){wait.current.delete(id);done(v)}},page:e=>pageEvent.current(e)});
    conn.current=c;c.restart();return()=>{c.stop();conn.current=null;latest.current=null;clearTimeout(noticeTimer.current);cancelClip()}
  },[cancelClip,note]);
  const subscribe=useCallback((fn:(f:Frame)=>void)=>{consumer.current=fn;const frame=latest.current;if(frame)fn(frame);return()=>{if(consumer.current===fn)consumer.current=null}},[]);
  const ack=useCallback((frameSeq:number)=>conn.current?.ackFrame(frameSeq),[]);
  const expose=useCallback((api:ViewportApi|null)=>{viewport.current=api},[]);
  function cmd(i:Intent){if(!conn.current?.state)return false;if(['navigate','back','forward','reload','tab.activate','tab.close','tab.new','tab.reopen','viewport'].includes(i.kind))cancelClip();const ok=!!conn.current.send(i);if(!ok)note('Không gửi được thao tác. Hãy kiểm tra kết nối hoặc giảm lượng văn bản.');return ok}
  function input(s:BrowserState,i:Intent){
    if(!s.activeTabId||scope(conn.current?.state||null)!==scope(s))return false;
    return cmd({...i,tabId:s.activeTabId,viewportSeq:s.viewportSeq});
  }
  // Ctrl+C and Ctrl+X read the remote selection through the page's own copy/cut, then fill the local clipboard.
  function transfer(kind:'clipboard.copy'|'clipboard.cut'){
    cancelClip();const s=conn.current?.state;if(!s?.activeTabId)return;
    const id=crypto.randomUUID(),token=epoch.current,k=scope(s),isCurrent=()=>token===epoch.current&&scope(conn.current?.state||null)===k;
    const ask=()=>new Promise<string|null>(resolve=>{
      const timer=setTimeout(()=>{wait.current.delete(id);resolve(null)},3000);
      const finish=(v:string|null)=>{clearTimeout(timer);resolve(v)};wait.current.set(id,finish);
      if(!input(s,{kind,reqId:id})){wait.current.delete(id);finish(null)}
    });
    void copyFromGesture(ask,isCurrent,browserWriter()).then(result=>{
      if(!isCurrent())return;if(result.mode==='manual')setManual({mode:'copy',text:result.text,scope:k});
      else if(result.mode==='copied')note(kind==='clipboard.cut'?'Đã cắt văn bản từ trang.':'Đã sao chép văn bản từ trang.');else if(result.mode==='empty')note('Không có văn bản được chọn để sao chép.');
    }).catch(()=>{if(isCurrent())note('Không thể sao chép lựa chọn này.')});
  }
  const copy=()=>transfer('clipboard.copy'),cut=()=>transfer('clipboard.cut');
  async function paste(plain=false){
    cancelClip();const s=conn.current?.state;if(!s?.activeTabId)return;const k=scope(s),token=epoch.current,isCurrent=()=>token===epoch.current&&scope(conn.current?.state||null)===k;
    try{if(!globalThis.isSecureContext||!navigator.clipboard?.readText)throw new Error('manual');const text=await navigator.clipboard.readText();if(!isCurrent())return;
      if(!text){const image=await clipboardImageItem();if(!isCurrent())return;if(image){void pasteImage(image);return}note('Bộ nhớ tạm không có văn bản.');return}
      if(!withinTextLimit(text)){note('Văn bản vượt giới hạn 64 KiB.');return}input(s,{kind:'clipboard.paste',reqId:crypto.randomUUID(),text,...(plain?{plain:true}:{})})}
    catch{if(isCurrent())setManual({mode:'paste',text:'',scope:k})}
  }
  async function clipboardImageItem(){
    try{for(const item of await navigator.clipboard.read()){const type=item.types.find(t=>t.startsWith('image/'));if(type)return await item.getType(type)}}catch{/* no image permission or content */}
    return null;
  }
  // Images are uploaded first, then pasted with the same native Ctrl+V gesture used for text.
  async function pasteImage(image:Blob){
    const s=conn.current?.state;if(!s?.activeTabId)return;
    if(imageBusy.current){note('Đang dán ảnh trước đó, vui lòng đợi.');return}
    cancelClip();const k=scope(s),token=epoch.current,isCurrent=()=>token===epoch.current&&scope(conn.current?.state||null)===k;
    imageBusy.current=true;note('Đang dán ảnh vào trang…');
    try{
      const png=await toPng(image);if(!isCurrent()||!conn.current)return;
      const uploadId=await conn.current.uploadImage(png,isCurrent);if(!isCurrent())return;
      if(!input(s,{kind:'clipboard.image',reqId:crypto.randomUUID(),uploadId}))return;
      note('Đã gửi ảnh vào trang.');
    }catch(e){if(isCurrent())note(e instanceof ImageTooLarge?'Ảnh quá lớn để dán (tối đa 15 MB).':'Không thể dán ảnh này. Hãy thử lại.')}
    finally{imageBusy.current=false}
  }
  async function writeLocal(text:string,done:string){
    try{if(!globalThis.isSecureContext||!navigator.clipboard?.writeText)throw new Error('manual');await navigator.clipboard.writeText(text);note(done)}
    catch{setManual({mode:'copy',text,scope:scope(stateRef.current)})}
  }
  const restore=()=>{viewport.current?.focus()};
  const focusAddress=()=>{const a=document.querySelector<HTMLInputElement>('input[aria-label="Địa chỉ"]');if(a&&!a.disabled){a.focus();a.select()}};
  function keyCombo(key:string,code:string,modifiers:number){const s=stateRef.current;if(!s)return;for(const action of ['down','up'])input(s,{kind:'key',action,key,code,modifiers,repeat:false})}
  // Find in page, as Chrome's find bar: incremental search while typing, Enter/Shift+Enter to step.
  function openFind(optimistic:boolean){const s=stateRef.current;if(!s?.activeTabId)return;
    setFind(f=>f&&f.tab===s.activeTabId?{...f,focus:f.focus+1,optimistic:optimistic&&f.optimistic}:{query:'',matches:0,active:0,focus:1,tab:s.activeTabId!,optimistic});
    const q=findRef.current?.query;if(q&&!optimistic)cmd({kind:'find',tabId:s.activeTabId,query:q,forward:true,again:false})}
  function findQuery(query:string){const f=findRef.current;if(!f)return;setFind({...f,query,...(query?{}:{matches:0,active:0})});clearTimeout(findTimer.current);
    findTimer.current=setTimeout(()=>{if(findRef.current?.tab===f.tab)cmd({kind:'find',tabId:f.tab,query,forward:true,again:false})},query.length<3?160:90)}
  function findStep(forward:boolean){const f=findRef.current;if(!f?.query)return;clearTimeout(findTimer.current);cmd({kind:'find',tabId:f.tab,query:f.query,forward,again:true})}
  function closeFind(){const f=findRef.current;clearTimeout(findTimer.current);if(f&&stateRef.current?.activeTabId===f.tab)cmd({kind:'find.stop',tabId:f.tab,select:!!f.query});setFind(null);restore()}
  async function print(){if(!await printView())note('Chưa có hình ảnh trang để in.')}
  async function toggleFullscreen(){
    try{
      const keyboard=(navigator as Navigator&{keyboard?:{lock?:()=>Promise<void>;unlock?:()=>void}}).keyboard;
      if(document.fullscreenElement){keyboard?.unlock?.();await document.exitFullscreen();return}
      await document.documentElement.requestFullscreen({navigationUI:'hide'});
      // Keyboard Lock is what lets Chrome hand Ctrl+T, Ctrl+W, Ctrl+Tab… to a page, and only in full screen.
      await keyboard?.lock?.().catch(()=>{});
      note('Toàn màn hình: Ctrl+T, Ctrl+W, Ctrl+Tab… hoạt động như trên Chrome. Nhấn giữ Esc để thoát.');
    }catch{note('Trình duyệt chưa cho phép chế độ toàn màn hình.')}
  }
  useEffect(()=>{const on=()=>setFullscreen(!!document.fullscreenElement);document.addEventListener('fullscreenchange',on);return()=>document.removeEventListener('fullscreenchange',on)},[]);
  function ui(c:UiCommand|LocalCommand){
    const s=stateRef.current,tab=s?.tabs.find(t=>t.id===s.activeTabId);if(!s)return;
    switch(c){
      case 'copy':copy();break;case 'cut':cut();break;
      case 'address':focusAddress();break;
      case 'find':openFind(false);break;
      case 'find-next':case 'find-prev':if(findRef.current?.query)findStep(c==='find-next');else openFind(false);break;
      case 'reload':case 'hard-reload':if(tab)cmd({kind:'reload',tabId:tab.id,...(c==='hard-reload'?{hard:true}:{})});break;
      case 'back':if(tab?.canBack)cmd({kind:'back',tabId:tab.id});break;
      case 'forward':if(tab?.canForward)cmd({kind:'forward',tabId:tab.id});break;
      case 'print':void print();break;
      case 'tab.new':if(s.tabs.length<8&&cmd({kind:'tab.new'}))setTimeout(focusAddress,250);break;
      case 'tab.close':if(tab)cmd({kind:'tab.close',tabId:tab.id});break;
      case 'tab.reopen':cmd({kind:'tab.reopen'});break;
      case 'tab.next':case 'tab.prev':{if(!tab)break;const i=s.tabs.indexOf(tab),n=s.tabs.length,next=s.tabs[(i+(c==='tab.next'?1:-1)+n)%n];if(next&&next!==tab)cmd({kind:'tab.activate',tabId:next.id});break}
      case 'zoom.in':case 'zoom.out':case 'zoom.reset':if(tab)cmd({kind:'zoom',tabId:tab.id,action:c.slice(5)});break;
    }
  }
  const uiRef=useRef(ui);uiRef.current=ui;
  // Browser shortcuts typed while Jarvis' own controls have focus act on the remote tab, as in Chrome.
  useEffect(()=>{
    const onKey=(e:KeyboardEvent)=>{
      if(e.defaultPrevented||e.isComposing||!conn.current?.state)return;
      const t=e.target;if(t instanceof Element&&t.closest('.keyboard-receiver,dialog,.context-menu'))return;
      const c=uiShortcut(e);if(!c)return;e.preventDefault();uiRef.current(c);
    };
    document.addEventListener('keydown',onKey);return()=>document.removeEventListener('keydown',onKey);
  },[]);
  pageEvent.current=e=>{
    if(e.kind==='cursor'){setPointerUi(p=>({...p,cursor:CURSORS.has(e.cursor)?e.cursor:'default'}));return}
    if(e.kind==='hover'){setPointerUi(p=>({...p,hover:e.url}));return}
    if(e.kind==='findResult'){setFind(f=>f&&f.tab===e.tabId&&f.query===e.query?{...f,matches:e.matches,active:e.active}:f);return}
    if(e.kind==='contextMenu'){
      const s=conn.current?.state,at=(e.menu.x>=0&&viewport.current?.toClient(e.menu.x,e.menu.y))||contextPoint.current;contextPoint.current=null;
      if(s&&at&&s.viewportSeq===e.viewportSeq)setMenu({x:at.x,y:at.y,info:e.menu,scope:scope(s)});return}
    const f=findRef.current;
    if(e.command==='find'){
      // The page answered Ctrl+F itself (its own search box): close our bar, undo any search it already ran,
      // and hand over focus and what was typed meanwhile.
      if(e.taken){if(f?.optimistic&&f.tab===e.tabId){clearTimeout(findTimer.current);setFind(null);if(f.query)cmd({kind:'find.stop',tabId:f.tab,select:false});restore();
        const s=stateRef.current;if(f.query&&s)input(s,{kind:'text',text:f.query})}return}
      setFind(v=>v?{...v,optimistic:false}:{query:'',matches:0,active:0,focus:1,tab:e.tabId,optimistic:false});return}
    if(e.taken)return;
    if(e.command==='find-next'||e.command==='find-prev'){if(f?.query)findStep(e.command==='find-next');else openFind(false);return}
    if(e.command==='print'){void print();return}
    if(e.command==='save')note('Jarvis Browser không lưu trang về máy: tải xuống đã bị tắt.');
  };
  function menuItems(info:MenuInfo,s:BrowserState):MenuItem[]{
    const tab=s.tabs.find(t=>t.id===s.activeTabId),items:MenuItem[]=[],sep=()=>{if(items.length&&items[items.length-1]!=='sep')items.push('sep')};
    const open=(url:string)=>cmd({kind:'tab.new',url,background:true});
    if(info.link){const url=info.link.url;items.push({label:'Mở đường liên kết trong thẻ mới',run:()=>open(url)});sep();items.push({label:'Sao chép địa chỉ đường liên kết',run:()=>void writeLocal(url,'Đã sao chép địa chỉ đường liên kết.')})}
    if(info.image?.url){const url=info.image.url;sep();items.push({label:'Mở hình ảnh trong thẻ mới',run:()=>open(url)},{label:'Sao chép địa chỉ hình ảnh',run:()=>void writeLocal(url,'Đã sao chép địa chỉ hình ảnh.')})}
    if(info.media?.url){const url=info.media.url,what=info.media.type==='video'?'video':'âm thanh';sep();items.push({label:'Mở '+what+' trong thẻ mới',run:()=>open(url)},{label:'Sao chép địa chỉ '+what,run:()=>void writeLocal(url,'Đã sao chép địa chỉ '+what+'.')})}
    const e=info.editable;
    if(e){sep();items.push({label:'Hoàn tác',hint:'Ctrl+Z',disabled:!e.undo,run:()=>keyCombo('z','KeyZ',2)},{label:'Làm lại',hint:'Ctrl+Shift+Z',disabled:!e.redo,run:()=>keyCombo('Z','KeyZ',10)});sep();
      items.push({label:'Cắt',hint:'Ctrl+X',disabled:!e.cut,run:cut},{label:'Sao chép',hint:'Ctrl+C',disabled:!e.copy,run:copy},{label:'Dán',hint:'Ctrl+V',disabled:!e.paste,run:()=>void paste()},
        {label:'Dán dưới dạng văn bản thuần túy',hint:'Ctrl+Shift+V',disabled:!e.paste,run:()=>void paste(true)},{label:'Chọn tất cả',hint:'Ctrl+A',disabled:!e.selectAll,run:()=>keyCombo('a','KeyA',2)})}
    else if(info.selection){sep();items.push({label:'Sao chép',hint:'Ctrl+C',run:copy})}
    if(info.selection){const q=info.selection;items.push({label:'Tìm “'+short(q,26)+'” trên Google',run:()=>cmd({kind:'tab.new',url:'https://www.google.com/search?q='+encodeURIComponent(q)})})}
    if(!info.link&&!info.image&&!info.media&&!e&&!info.selection){
      items.push({label:'Quay lại',hint:'Alt+Mũi tên trái',disabled:!tab?.canBack,run:()=>ui('back')},{label:'Tiến',hint:'Alt+Mũi tên phải',disabled:!tab?.canForward,run:()=>ui('forward')},{label:'Tải lại',hint:'Ctrl+R',run:()=>ui('reload')});sep();
      items.push({label:'Tìm trong trang...',hint:'Ctrl+F',run:()=>openFind(false)},{label:'In...',hint:'Ctrl+P',run:()=>void print()});
    }else if(info.selection&&!e){sep();items.push({label:'In...',hint:'Ctrl+P',run:()=>void print()})}
    return items;
  }
  async function logout(){cancelClip();try{const r=await req('logout',{});if(!r.ok&&r.status!==401)throw new Error('logout');conn.current?.stop();leave()}catch{setLogoutError(true)}}
  const retry=async()=>{try{const r=await req('session');if(r.status===401||r.ok&&!(await r.json()).authenticated){leave();return}}catch{/* stay and retry */}conn.current?.restart()};
  const dialog=state?.dialog;
  const finishDialog=(accept:boolean)=>{if(dialog)cmd({kind:'dialog.reply',dialogId:dialog.id,accept,...(accept&&dialog.type==='prompt'?{promptText:reply}:{})});setReply('')};
  useLayoutEffect(()=>{setReply('')},[dialog?.id]);
  const shownMenu=menu&&state&&menu.scope===scope(state)?menu:null;
  return <div className="shell"><BrowserChrome state={state} phase={phase} command={cmd} copy={copy} paste={()=>void paste()} logout={()=>void logout()} addressFocus={cancelClip} notify={note}
    zoom={action=>ui(('zoom.'+action) as LocalCommand)} fullscreen={fullscreen} toggleFullscreen={()=>void toggleFullscreen()}/>
  <div className="stage">
  {find&&state?.activeTabId===find.tab&&<FindBar query={find.query} matches={find.matches} active={find.active} focusToken={find.focus} setQuery={findQuery} step={findStep} close={closeFind}/>}
  <RemoteViewport state={state} phase={phase} subscribe={subscribe} input={input} resize={(width,height)=>cmd({kind:'viewport',width,height})} copy={copy} pasteImage={image=>void pasteImage(image)} note={note} retry={()=>void retry()}
    ack={ack} local={c=>ui(c)} findShortcut={()=>openFind(true)} contextPoint={(x,y)=>{contextPoint.current={x,y};setMenu(null)}} cursor={pointerUi.cursor} hover={pointerUi.hover} expose={expose}/>
  </div>
  {shownMenu&&<ContextMenu x={shownMenu.x} y={shownMenu.y} items={menuItems(shownMenu.info,state!)} close={focusBack=>{setMenu(null);if(focusBack)restore()}}/>}
  {toast&&<div className="toast" role="status">{toast}<button className="icon-button" aria-label="Đóng thông báo" onClick={()=>setToast('')}><Icon name="close" size={14}/></button></div>}
  {logoutError?<Modal title="Chưa đăng xuất" close={()=>setLogoutError(false)}><p>Máy chủ chưa xác nhận kết thúc phiên. Hãy kiểm tra kết nối và thử lại.</p><button className="primary" onClick={()=>{setLogoutError(false);void logout()}}>Thử lại</button></Modal>:
   dialog?<Modal key={dialog.id} title={dialog.type==='alert'?'Thông báo từ trang':'Yêu cầu từ trang'} close={()=>finishDialog(false)}><p className="site-message">{dialog.message}</p>{dialog.type==='prompt'&&<label>Nội dung trả lời<input value={reply} onChange={e=>setReply(e.target.value)} maxLength={8192}/></label>}<div className="modal-actions">{dialog.type!=='alert'&&<button className="secondary" onClick={()=>finishDialog(false)}>Hủy</button>}<button className="primary" onClick={()=>finishDialog(true)}>Đồng ý</button></div></Modal>:
   manual&&manual.scope===scope(state)?<Modal title={manual.mode==='copy'?'Sao chép thủ công':'Dán văn bản vào trang'} close={()=>{cancelClip();restore()}}><p>{manual.mode==='copy'?'Chọn văn bản bên dưới rồi sao chép bằng bàn phím hoặc menu của thiết bị.':'Dán văn bản vào ô dưới đây. Nội dung chỉ được gửi khi bạn xác nhận.'}</p><textarea aria-label="Văn bản" autoFocus value={manual.text} readOnly={manual.mode==='copy'} onFocus={e=>{if(manual.mode==='copy')e.currentTarget.select()}} onChange={e=>setManual({...manual,text:e.target.value})}/>
   <div className="modal-actions"><button className="secondary" onClick={()=>{cancelClip();restore()}}>{manual.mode==='paste'?'Hủy':'Đóng'}</button>{manual.mode==='paste'&&<button className="primary" disabled={!manual.text} onClick={()=>{if(!withinTextLimit(manual.text)){note('Văn bản vượt giới hạn 64 KiB.');return}if(state&&scope(conn.current?.state||null)===manual.scope)input(state,{kind:'clipboard.paste',reqId:crypto.randomUUID(),text:manual.text});cancelClip();restore()}}>Dán vào trang</button>}</div></Modal>:null}
  </div>
}
export default function App(){
  const [auth,setAuth]=useState<'checking'|'yes'|'no'|'error'>('checking');
  const check=useCallback(async()=>{setAuth('checking');try{const r=await req('session');if(r.status===401){setAuth('no');return}if(!r.ok)throw new Error('unavailable');const result=await r.json();setAuth(result.authenticated===true?'yes':'no')}catch{setAuth('error')}},[]);
  useEffect(()=>{void check()},[check]);
  if(auth==='no')return <Login enter={()=>setAuth('yes')}/>;if(auth==='yes')return <Workspace leave={()=>setAuth('no')}/>;
  return <div className="boot"><Brand/><h1>{auth==='error'?'Không thể kiểm tra phiên':'Đang kiểm tra phiên…'}</h1>{auth==='error'&&<button className="secondary" onClick={()=>void check()}>Thử lại</button>}</div>
}
