import { useCallback,useEffect,useLayoutEffect,useRef,useState,type FormEvent,type ReactNode } from 'react';
import BrowserChrome from './BrowserChrome';
import RemoteViewport from './RemoteViewport';
import {Brand,Icon,Orbital} from './Visual';
import {Connection,type BrowserState,type Frame,type Phase} from './transport';
import {browserWriter,copyFromGesture,withinTextLimit} from './clipboard';
import type {Intent} from './keyboard';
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
function Workspace({leave}: {leave:()=>void}){
  const conn=useRef<Connection|null>(null),consumer=useRef<((f:Frame)=>void)|null>(null),latest=useRef<Frame|null>(null);
  const [state,setState]=useState<BrowserState|null>(null),[phase,setPhase]=useState<Phase>('connecting'),[toast,setToast]=useState('');
  const [manual,setManual]=useState<Manual|null>(null),[reply,setReply]=useState('');
  const [logoutError,setLogoutError]=useState(false);const epoch=useRef(0),noticeTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const wait=useRef(new Map<string,(v:string|null)=>void>());
  const cancelClip=useCallback(()=>{epoch.current++;for(const resolve of wait.current.values())resolve(null);wait.current.clear();setManual(null)},[]);
  const note=useCallback((value:string)=>{clearTimeout(noticeTimer.current);setToast(value);noticeTimer.current=setTimeout(()=>setToast(''),4500)},[]);
  useEffect(()=>{let lastScope='';const c=new Connection({status:(phase,code)=>{setPhase(phase);if(code===4401||code===4001)leave()},state:s=>{const k=scope(s);if(k!==lastScope){latest.current=null;cancelClip();setReply('');lastScope=k}setState(s)},frame:f=>{latest.current=f;consumer.current?.(f)},error:note,clipboard:(id,v)=>{const done=wait.current.get(id);if(done){wait.current.delete(id);done(v)}}});
    conn.current=c;c.restart();return()=>{c.stop();conn.current=null;latest.current=null;clearTimeout(noticeTimer.current);cancelClip()}
  },[cancelClip,note]);
  const subscribe=useCallback((fn:(f:Frame)=>void)=>{consumer.current=fn;const frame=latest.current;if(frame)fn(frame);return()=>{if(consumer.current===fn)consumer.current=null}},[]);
  function cmd(i:Intent){if(!conn.current?.state)return false;if(['navigate','back','forward','reload','tab.activate','tab.close','tab.new','viewport'].includes(i.kind))cancelClip();const ok=conn.current.send(i);if(!ok)note('Không gửi được thao tác. Hãy kiểm tra kết nối hoặc giảm lượng văn bản.');return ok}
  function input(s:BrowserState,i:Intent){
    if(!s.activeTabId||scope(conn.current?.state||null)!==scope(s))return false;
    return cmd({...i,tabId:s.activeTabId,viewportSeq:s.viewportSeq});
  }
  function copy(){
    cancelClip();const s=conn.current?.state;if(!s?.activeTabId)return;
    const id=crypto.randomUUID(),token=epoch.current,k=scope(s),isCurrent=()=>token===epoch.current&&scope(conn.current?.state||null)===k;
    const ask=()=>new Promise<string|null>(resolve=>{
      const timer=setTimeout(()=>{wait.current.delete(id);resolve(null)},3000);
      const finish=(v:string|null)=>{clearTimeout(timer);resolve(v)};wait.current.set(id,finish);
      if(!input(s,{kind:'clipboard.copy',reqId:id})){wait.current.delete(id);finish(null)}
    });
    void copyFromGesture(ask,isCurrent,browserWriter()).then(result=>{
      if(!isCurrent())return;if(result.mode==='manual')setManual({mode:'copy',text:result.text,scope:k});
      else if(result.mode==='copied')note('Đã sao chép văn bản từ trang.');else if(result.mode==='empty')note('Không có văn bản được chọn để sao chép.');
    }).catch(()=>{if(isCurrent())note('Không thể sao chép lựa chọn này.')});
  }
  async function paste(){
    cancelClip();const s=conn.current?.state;if(!s?.activeTabId)return;const k=scope(s),token=epoch.current,isCurrent=()=>token===epoch.current&&scope(conn.current?.state||null)===k;
    try{if(!globalThis.isSecureContext||!navigator.clipboard?.readText)throw new Error('manual');const text=await navigator.clipboard.readText();if(!isCurrent())return;if(!text){note('Bộ nhớ tạm không có văn bản.');return}if(!withinTextLimit(text)){note('Văn bản vượt giới hạn 64 KiB.');return}input(s,{kind:'clipboard.paste',reqId:crypto.randomUUID(),text})}
    catch{if(isCurrent())setManual({mode:'paste',text:'',scope:k})}
  }
  const restore=()=>{document.querySelector<HTMLTextAreaElement>('.keyboard-receiver:not(:disabled)')?.focus({preventScroll:true})};
  async function logout(){cancelClip();try{const r=await req('logout',{});if(!r.ok&&r.status!==401)throw new Error('logout');conn.current?.stop();leave()}catch{setLogoutError(true)}}
  const retry=async()=>{try{const r=await req('session');if(r.status===401||r.ok&&!(await r.json()).authenticated){leave();return}}catch{/* stay and retry */}conn.current?.restart()};
  const dialog=state?.dialog;
  const finishDialog=(accept:boolean)=>{if(dialog)cmd({kind:'dialog.reply',dialogId:dialog.id,accept,...(accept&&dialog.type==='prompt'?{promptText:reply}:{})});setReply('')};
  useLayoutEffect(()=>{setReply('')},[dialog?.id]);
  return <div className="shell"><BrowserChrome state={state} phase={phase} command={cmd} copy={copy} paste={()=>void paste()} logout={()=>void logout()} addressFocus={cancelClip} notify={note}/>
  <RemoteViewport state={state} phase={phase} subscribe={subscribe} input={input} resize={(width,height)=>cmd({kind:'viewport',width,height})} copy={copy} note={note} retry={()=>void retry()}/>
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
