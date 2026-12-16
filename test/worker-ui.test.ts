import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';

const fixture=`<title>UI fixture</title><style>*{margin:0;font:16px/20px sans-serif}p,a,input,#custom,#wcustom,#stop,#late,#far,iframe{position:absolute}p{left:10px;top:10px}a{left:10px;top:60px}input{left:10px;top:100px;width:300px;height:30px}#custom,#wcustom{left:500px;top:10px;width:200px;height:100px;background:#eee}#wcustom{top:150px}#stop,#late{left:10px;top:150px;width:120px;height:30px;background:#ddd}#late{left:150px}#far{left:10px;top:3000px}iframe{border:0;left:500px;top:300px;width:300px;height:150px}#fx{top:480px}#fb{left:850px;top:150px;width:200px;height:100px}#fz{left:1100px;top:500px;width:50px;height:50px;zoom:3}</style>
<p id="p">Hello world selection Việt Nam</p><a id="a" href="http://fixture.invalid/next">Next page</a><input id="i" value="cut me please"><div id="custom"></div><div id="wcustom"></div><div id="stop"></div><div id="late"></div><div id="far">Viet again</div><iframe id="fx" src="http://other.invalid/frame"></iframe><iframe id="fb" src="http://busy.invalid/frame"></iframe>
<script>
const show=v=>{document.title=v};
document.getElementById('custom').addEventListener('contextmenu',e=>e.preventDefault());
addEventListener('contextmenu',e=>{if(e.target.id==='wcustom')e.preventDefault()});
// B makes the cross-site "ad" frame run a long script, as a busy ad does.
addEventListener('keydown',e=>{if(e.code==='KeyB'&&!e.ctrlKey)document.getElementById('fb').contentWindow.postMessage('busy','*')});
// Like a React onContextMenu that only stops propagation; afterwards the page adds its own window-level menu.
document.getElementById('stop').addEventListener('contextmenu',e=>{e.stopPropagation();addEventListener('contextmenu',ev=>{if(ev.target.id==='late')ev.preventDefault()})});
addEventListener('keydown',e=>{if(e.ctrlKey&&e.code==='KeyS')e.preventDefault();if(!e.ctrlKey)show('key:'+e.code+':'+e.key)});
document.addEventListener('selectionchange',()=>{const s=String(getSelection());if(s)show('sel:'+s)});
document.addEventListener('visibilitychange',()=>show('vis:'+document.visibilityState));
document.getElementById('i').addEventListener('input',e=>show('input:'+e.target.value));
const frame=(id,html)=>{const f=document.createElement('iframe');f.id=id;f.srcdoc=html;document.body.append(f);};
frame('fi','<style>*{margin:0;font:16px/20px sans-serif}a{position:absolute;left:10px;top:10px}</style><a href="http://fixture.invalid/inner">Inner link</a>'+
 '<scr'+'ipt>addEventListener("keydown",e=>{if(e.ctrlKey&&e.code==="KeyF")e.preventDefault()});addEventListener("wheel",e=>{if(e.ctrlKey)e.preventDefault()},{passive:false})</scr'+'ipt>');
frame('fz','zoomed');
</script>`;
// A cross-site frame: Chromium renders it in another process, out of reach of the tab's own helper.
const crossSite='<style>*{margin:0;font:16px/20px sans-serif}a{position:absolute;left:10px;top:10px}</style><a href="http://other.invalid/x">Other link</a>'+
 '<script>addEventListener("keydown",e=>{if(e.ctrlKey&&e.code==="KeyF")e.preventDefault()});addEventListener("wheel",e=>{if(e.ctrlKey)e.preventDefault()},{passive:false})</script>';

test('remote page UI: drag selection, cursor, context menu, keys, shortcuts, background tab, find, zoom and cut',{timeout:90_000},async t=>{
 const candidates=[process.env.JB_TEST_CHROMIUM_PATH,chromium.executablePath(),
   ...(process.platform==='win32'?[path.join(process.env.ProgramFiles||'C:/Program Files','Google/Chrome/Application/chrome.exe'),path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe')]:[])];
 const exe=candidates.find(s=>s&&existsSync(s))||chromium.executablePath();
 if(!existsSync(exe)){t.skip('Playwright Chromium not installed on this machine');return;}
 const {launchSession}=await import('../apps/worker/src/chromium.js');
 const proxy=createServer((req,res)=>{
  const u=new URL(req.url||'/','http://fixture.invalid');
  if(!['fixture.invalid','other.invalid','busy.invalid'].includes(u.hostname)){res.writeHead(403);res.end();return;}
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end(u.hostname==='busy.invalid'?'<script>addEventListener("message",()=>{const t=Date.now()+4000;while(Date.now()<t){}})</script>ad':
   u.hostname==='other.invalid'?crossSite:u.pathname==='/next'?'<title>Next</title>next':fixture);
 });
 t.after(async()=>{if(!proxy.listening)return;const closed=new Promise<void>((resolve,reject)=>proxy.close(err=>err?reject(err):resolve()));proxy.closeAllConnections();await closed;});
 proxy.on('connect',(_req,s)=>s.destroy());proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
 const port=(proxy.address() as {port:number}).port;const base=await mkdtemp(path.join(os.tmpdir(),'jb-ui-test-'));
 t.after(()=>rm(base,{force:true,recursive:true}));
 const privateX=process.platform==='linux'&&process.env.JB_TEST_PRIVATE_X11==='1';
 let state:any;const events:any[]=[];let frames=0;
 const browser=await launchSession({profileRoot:base,proxy:'http://127.0.0.1:'+port,executablePath:exe,headless:!privateX},(m:any)=>{if(m.kind==='state')state=m;else if(m.kind==='frame')frames++;else events.push(m);},()=>true);
 const wait=async(f:()=>unknown,label:string)=>{for(let i=0;i<120;i++){if(f())return;await new Promise(r=>setTimeout(r,50));}assert.fail(label+' '+JSON.stringify(state)+' '+JSON.stringify(events.slice(-5)));};
 const take=(kind:string)=>events.filter(e=>e.kind===kind);
 try{
  await browser.attach(1);await wait(()=>state?.tabs?.length,'initial tab');const tab=state.activeTabId;
  await browser.command({kind:'navigate',url:'http://fixture.invalid/',tabId:tab,generation:1});
  await wait(()=>state.tabs[0].title==='UI fixture'&&!state.tabs[0].loading,'fixture loaded');
  // An unchanged page costs nothing: once it has settled (one sharp still included) no more frames are produced.
  await new Promise(r=>setTimeout(r,1500));const settled=frames;await new Promise(r=>setTimeout(r,2000));
  assert.ok(frames-settled<=1,'an idle page kept streaming '+(frames-settled)+' frames');
  assert.equal(state.tabs[0].zoom,1,'an iframe with CSS zoom does not change the tab zoom');
  const W=()=>state.width,H=()=>state.height;
  const send=async(m:Record<string,unknown>)=>{for(let i=0;;i++){try{return await browser.command({...m,tabId:tab,generation:1,viewportSeq:state.viewportSeq});}catch(e){if(i>40)throw e;await new Promise(r=>setTimeout(r,50));}}};
  const ptr=(action:string,x:number,y:number,extra:Record<string,unknown>={})=>send({kind:'pointer',action,x:x/W(),y:y/H(),button:action==='move'?'none':'left',buttons:action==='up'?0:1,clickCount:action==='move'?0:1,...extra});
  const right=async(x:number,y:number)=>{await ptr('down',x,y,{button:'right',buttons:2});await ptr('up',x,y,{button:'right',buttons:0});};
  const key=async(code:string,k:string,modifiers=0,text?:string)=>{await send({kind:'key',action:'down',key:k,code,modifiers,repeat:false,...(text?{text}:{})});await send({kind:'key',action:'up',key:k,code,modifiers,repeat:false});};

  // A held left button drags a text selection, as with a real mouse.
  await ptr('down',12,20);for(const x of [60,120,180])await ptr('move',x,20);await ptr('up',180,20);
  await wait(()=>/^sel:Hello world/.test(state.tabs[0].title),'drag selected text');

  // Hovered link URL and cursor shape follow the pointer.
  await ptr('move',30,70,{buttons:0});
  await wait(()=>take('hover').some(e=>e.url==='http://fixture.invalid/next'),'hovered link URL');
  await wait(()=>take('cursor').some(e=>e.cursor==='pointer'),'hand cursor over the link');
  await ptr('move',40,20,{buttons:0});
  await wait(()=>take('cursor').at(-1)?.cursor==='text','I-beam over text');

  // Our menu replaces Chromium's invisible one, unless the page draws its own.
  await right(30,70);
  await wait(()=>take('contextMenu').length===1,'context menu for the link');
  assert.equal(take('contextMenu')[0].link?.url,'http://fixture.invalid/next',JSON.stringify(take('contextMenu')[0]));
  await right(550,50);await new Promise(r=>setTimeout(r,400));
  assert.equal(take('contextMenu').length,1,'a page-drawn menu suppresses ours');
  await right(550,190);await new Promise(r=>setTimeout(r,400));
  assert.equal(take('contextMenu').length,1,'a menu the page draws from a window listener suppresses ours too');
  await right(50,115);
  await wait(()=>take('contextMenu').length===2,'context menu for the input');
  assert.equal(take('contextMenu')[1].editable?.paste,true);
  // Inside a same-origin frame: the frame's own link, shown where the owner clicked.
  await right(530,320);
  await wait(()=>take('contextMenu').length===3,'context menu inside the frame');
  assert.deepEqual([take('contextMenu')[2].link?.url,take('contextMenu')[2].x],['http://fixture.invalid/inner',-1]);
  // A page that stops the event without cancelling it gets Chrome's default menu (ours); a window listener the
  // page adds later still decides first.
  await right(60,165);
  await wait(()=>take('contextMenu').length===4,'default menu after stopPropagation');
  await right(200,165);await new Promise(r=>setTimeout(r,400));
  assert.equal(take('contextMenu').length,4,'a later window listener that draws its own menu suppresses ours');
  // A cross-site frame has its own helper: its link, shown where the owner clicked.
  await right(530,500);
  await wait(()=>take('contextMenu').length===5,'context menu inside the cross-site frame');
  assert.deepEqual([take('contextMenu')[4].link?.url,take('contextMenu')[4].x],['http://other.invalid/x',-1]);

  // A printable key arrives as a real keystroke; Chrome's shortcuts run only if the page leaves them.
  await ptr('down',900,400);await ptr('up',900,400);
  await key('KeyK','k',0,'k');
  await wait(()=>state.tabs[0].title==='key:KeyK:k','page saw a real keydown with its character');
  await key('KeyF','f',2);await key('KeyS','s',2);
  await wait(()=>take('shortcut').length===2,'shortcut answers');
  assert.deepEqual(take('shortcut').map(e=>[e.command,e.taken]),[['find',false],['save',true]]);
  // A frame that handles Ctrl+F or Ctrl+wheel itself keeps them, as in Chrome.
  await ptr('down',700,420);await ptr('up',700,420);
  await key('KeyF','f',2);
  await wait(()=>take('shortcut').length===3,'shortcut answer from the frame');
  assert.deepEqual([take('shortcut')[2].command,take('shortcut')[2].taken],['find',true]);
  await send({kind:'wheel',x:700/W(),y:420/H(),deltaX:0,deltaY:-100,modifiers:2});await new Promise(r=>setTimeout(r,600));
  assert.deepEqual([take('notice').length,state.tabs[0].zoom],[0,1],'the frame consumed Ctrl+wheel: no page zoom');
  // The same inside a cross-site frame.
  await ptr('down',700,600);await ptr('up',700,600);
  await key('KeyF','f',2);
  await wait(()=>take('shortcut').length===4,'shortcut answer from the cross-site frame');
  assert.deepEqual([take('shortcut')[3].command,take('shortcut')[3].taken],['find',true]);
  await send({kind:'wheel',x:700/W(),y:600/H(),deltaX:0,deltaY:-100,modifiers:2});await new Promise(r=>setTimeout(r,600));
  assert.deepEqual([take('notice').length,state.tabs[0].zoom],[0,1],'the cross-site frame consumed Ctrl+wheel');
  // A busy cross-site frame neither hides the answer of the frame that got the key nor holds input meanwhile.
  await ptr('down',900,400);await ptr('up',900,400);await key('KeyB','b',0,'b');await new Promise(r=>setTimeout(r,200));
  await ptr('down',700,420);await ptr('up',700,420);
  const asked=Date.now();await key('KeyF','f',2);
  await wait(()=>take('shortcut').length===5,'shortcut answer next to a busy frame');
  assert.equal(take('shortcut')[4].taken,true);assert.ok(Date.now()-asked<2000,'answered after '+(Date.now()-asked)+' ms');

  // Ctrl+click opens the link in a background tab.
  await ptr('down',30,70,{modifiers:2});await ptr('up',30,70,{modifiers:2});
  await wait(()=>state.tabs.length===2,'background tab opened');
  assert.equal(state.activeTabId,tab,'the current tab stays in front');
  // "Open link in new tab" from our menu: the tab on screen keeps Chromium's foreground.
  await browser.command({kind:'tab.new',url:'http://fixture.invalid/next',background:true,generation:1});
  await wait(()=>state.tabs.length===3,'menu-opened background tab');
  await new Promise(r=>setTimeout(r,600));
  assert.equal(state.activeTabId,tab);assert.notEqual(state.tabs[0].title,'vis:hidden','the tab on screen stays visible');

  if(privateX){
   // Chromium's own zoom through the browser window: crisp, per site, reported back as the tab zoom.
   await browser.command({kind:'zoom',tabId:tab,generation:1,action:'in'});
   await wait(()=>state.tabs.find((v:any)=>v.id===tab)?.zoom===1.1,'zoom 110%');
   await browser.command({kind:'zoom',tabId:tab,generation:1,action:'reset'});
   await wait(()=>state.tabs.find((v:any)=>v.id===tab)?.zoom===1,'zoom reset');
   // Ctrl+X uses the page's own cut and fills the clipboard result.
   await ptr('down',50,115);await ptr('up',50,115);await key('KeyA','a',2);
   await send({kind:'clipboard.cut',reqId:'cut'});
   await wait(()=>take('clipboardResult').some(e=>e.reqId==='cut'&&e.text==='cut me please'),'cut text returned');
   await wait(()=>state.tabs[0].title==='input:','cut removed the text from the field');
  }

  // Find in page ignores case and Vietnamese diacritics like Chrome, steps through matches, selects on close.
  await browser.command({kind:'find',tabId:tab,generation:1,query:'viet',forward:true,again:false});
  await wait(()=>take('findResult').length===1,'find result');
  assert.deepEqual([take('findResult')[0].matches,take('findResult')[0].active],[2,1]);
  await browser.command({kind:'find',tabId:tab,generation:1,query:'viet',forward:true,again:true});
  await wait(()=>take('findResult').length===2,'next match');
  assert.equal(take('findResult')[1].active,2);
  await browser.command({kind:'find.stop',tabId:tab,generation:1,select:true});
  await wait(()=>state.tabs[0].title==='sel:Viet','closing find selects the active match');
 }finally{await browser.close();}
});
