import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {deflateSync} from 'node:zlib';
import {chromium} from 'playwright';

const crcTable=Array.from({length:256},(_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
const crc=(b:Buffer)=>{let c=~0;for(const x of b)c=crcTable[(c^x)&255]^(c>>>8);return ~c>>>0;};
// Noisy RGBA does not compress, so the larger fixture exceeds the helper's 64 KiB direct transfer and uses INCR.
function fixturePng(w:number,h:number){
 const row=w*4+1,raw=Buffer.alloc(row*h);let seed=w*h;
 for(let i=0;i<raw.length;i++){seed=(Math.imul(seed,1103515245)+12345)>>>0;raw[i]=i%row?seed>>>24:0;}
 const chunk=(type:string,data:Buffer)=>{const b=Buffer.alloc(data.length+12);b.writeUInt32BE(data.length);b.write(type,4,'latin1');data.copy(b,8);
  b.writeUInt32BE(crc(b.subarray(4,8+data.length)),8+data.length);return b;};
 const head=Buffer.alloc(13);head.writeUInt32BE(w);head.writeUInt32BE(h,4);head[8]=8;head[9]=6;
 return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',head),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}

test('isolated Chromium fixture: committed URL, popup, dialog, native inputs, screencast, cleanup', {timeout:45_000},async t=>{
 // Opt-in browser executable is for a local isolated fixture, never the production worker.
 const candidates=[process.env.JB_TEST_CHROMIUM_PATH,chromium.executablePath(),
   ...(process.platform==='win32'?[path.join(process.env.ProgramFiles||'C:/Program Files','Google/Chrome/Application/chrome.exe'),path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe')]:[])];
 const exe=candidates.find(s=>s&&existsSync(s))||chromium.executablePath();
 if(!existsSync(exe)){t.skip('Playwright Chromium not installed on this machine');return;}
 const {launchSession}=await import('../apps/worker/src/chromium.js');
 const proxy=createServer((req,res)=>{
  const u=new URL(req.url||'/', 'http://fixture.invalid');
  if(u.hostname!=='fixture.invalid'){res.writeHead(403);res.end();return;}
  if(u.pathname==='/fail'){req.socket.destroy();return;}
  if(u.pathname==='/artifact'){res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="fixture.txt"'});res.end('fixture only');return;}
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end('<title>Fixture '+(u.pathname==='/popup'?'popup':'page')+'</title><style>*{margin:0}input{width:400px;height:100px;display:block}#upload,#download{position:absolute;left:0}#upload{top:150px}#download{top:260px}</style><input aria-label="fixture" oninput="document.title=this.value"><a target="_blank" href="http://fixture.invalid/popup">Open tab</a> <button onclick="alert(123)">Dialog</button><input id="upload" type="file"><a id="download" download href="/artifact">Download fixture</a>'+
   '<script>addEventListener("paste",async e=>{const f=e.clipboardData&&e.clipboardData.files[0];if(f){const b=await createImageBitmap(f);document.title="image:"+f.type+":"+b.width+"x"+b.height;}})</script>');
 });
 // Register cleanup before startup; sandbox launch failures must not leave the test runner alive.
 t.after(async()=>{
  if(!proxy.listening)return;
  const closed=new Promise<void>((resolve,reject)=>proxy.close(err=>err?reject(err):resolve()));
  proxy.closeAllConnections();await closed;
 });
 proxy.on('connect',(_req,s)=>s.destroy());proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
 const port=(proxy.address() as {port:number}).port;const base=await mkdtemp(path.join(os.tmpdir(),'jb-browser-test-'));
 t.after(async()=>{try{assert.deepEqual(await readdir(base),[]);}finally{await rm(base,{force:true,recursive:true});}});
 const privateX=process.platform==='linux'&&process.env.JB_TEST_PRIVATE_X11==='1';
 let state:any;let dialog:any;let frames=0;const seen:string[]=[];const copied=new Map<string,string|null>();
 const browser=await launchSession({profileRoot:base,proxy:'http://127.0.0.1:'+port,executablePath:exe,headless:!privateX},(m:any)=>{if(m.kind==='state'){state=m;dialog=m.dialog;}else if(m.kind==='frame')frames++;else if(m.kind==='clipboardResult')copied.set(m.reqId,m.text);else if(m.kind==='error')seen.push(m.message);},()=>true);
 async function wait(f:()=>boolean,label:string){for(let i=0;i<100;i++){if(f())return;await new Promise(r=>setTimeout(r,45));}assert.fail(label);}
 try{
  await browser.attach(1);await wait(()=>!!state?.tabs?.length,'initial tab'); const tab=state.activeTabId;
  await browser.command({kind:'navigate',url:'http://fixture.invalid/',tabId:tab,generation:1});
  await wait(()=>state.tabs.some((v:any)=>v.title==='Fixture page'&&v.url==='http://fixture.invalid/'),'fixture URL/title');
  await wait(()=>frames>0,'viewport screencast produced a frame');
  const old=state.viewportSeq;await browser.command({kind:'reload',tabId:tab,generation:1});
  await wait(()=>state.viewportSeq!==old&&!state.tabs[0].loading,'document navigation invalidated input epoch');
  await assert.rejects(()=>browser.command({kind:'text',text:'stale',tabId:tab,generation:1,viewportSeq:old}));
  const input=async(m:Record<string,any>)=>browser.command({...m,tabId:tab,generation:1,viewportSeq:state.viewportSeq});
  const click=async(x:number,y:number)=>{for(const act of ['down','up'])await input({kind:'pointer',action:act,x:x/state.width,y:y/state.height,button:'left',buttons:act==='down'?1:0,clickCount:1});};
  await click(80,40);await input({kind:'text',text:'Việt'});await wait(()=>state.tabs.some((v:any)=>v.title==='Việt'),'native Unicode input');
  if(privateX){
   const clipboard=async(stage:string,m:Record<string,any>)=>{
    try{await input(m);}catch(cause){throw new Error('Native X11 clipboard failed: '+stage,{cause});}
   };
   const ctrlA=async()=>{for(const action of ['down','up'])await input({kind:'key',action,code:'KeyA',key:'a',repeat:false,modifiers:2});};
   await ctrlA();await clipboard('copy selected text',{kind:'clipboard.copy',reqId:'selected'});
   assert.equal(copied.get('selected'),'Việt','native X11 copy returned the selected fixture text');
   await clipboard('paste text once',{kind:'clipboard.paste',reqId:'replace',text:'Xin chào'});
   await wait(()=>state.tabs[0].title==='Xin chào','real X11 paste once');
   const large=fixturePng(200,160);
   assert.ok(large.length>64*1024,'the large fixture must exceed one direct X11 property write and use INCR');
   for(const [png,w,h] of [[fixturePng(3,2),3,2],[large,200,160]] as const){
    await clipboard('paste image '+png.length+' bytes',{kind:'clipboard.image',reqId:'image-'+w,png});
    await wait(()=>state.tabs[0].title==='image:image/png:'+w+'x'+h,'real X11 image paste reaches the page as a PNG file ('+png.length+' bytes)');
   }
   await click(110,40);await clipboard('copy without selection',{kind:'clipboard.copy',reqId:'empty'});
   assert.equal(copied.get('empty'),null,'no stale selection');
  }
  await click(25,112);
  await wait(()=>state.tabs.length===2&&state.tabs.some((v:any)=>v.id!==tab&&v.id===state.activeTabId&&v.url==='http://fixture.invalid/popup'),'ordinary popup registered and activated');
  const popup=state.tabs.find((v:any)=>v.id!==tab).id;assert.equal(state.activeTabId,popup);
  await browser.command({kind:'tab.close',tabId:popup,generation:1});
  await wait(()=>state.activeTabId===tab&&state.tabs.length===1,'popup closed and original regained focus');
  const pressed=click(90,112);await wait(()=>!!dialog,'JavaScript dialog surfaced');await browser.command({kind:'dialog.reply',dialogId:dialog.id,accept:true,generation:1});await pressed;
  await click(28,160);await wait(()=>state.tabs.some((v:any)=>v.error==='File uploads are disabled.'),'file chooser intercepted');
  await click(30,268);await wait(()=>state.tabs.some((v:any)=>v.error==='Downloads are disabled.'),'native download denied');
  await browser.command({kind:'navigate',url:'http://fixture.invalid/fail',tabId:tab,generation:1});
  await wait(()=>state.tabs.some((v:any)=>v.error==='Page could not be loaded.'),'navigation failure surfaced without prior upload/download status');
  assert.equal(state.tabs.find((v:any)=>v.id===tab).url,'http://fixture.invalid/');
  await assert.rejects(()=>browser.command({kind:'navigate',tabId:tab,generation:1,url:'file:///tmp/private'}));
  await browser.detach();await browser.attach(2);assert.equal(state.generation,2);
  assert.ok(state.tabs.find((v:any)=>v.id===tab).error,'failed document reconnects as error, never streams an internal Chrome error page');
  await browser.command({kind:'navigate',tabId:tab,generation:2,url:'http://fixture.invalid/'});
  await wait(()=>state.tabs[0].title==='Fixture page'&&!state.tabs[0].loading&&!state.tabs[0].error,'returned to fixture');
  await browser.detach();const baseline=frames;await browser.attach(3);await wait(()=>state.generation===3&&frames>baseline,'reconnect produced fresh viewport');
  for(let i=0;i<7;i++)await browser.command({kind:'tab.new',generation:3});
  await assert.rejects(()=>browser.command({kind:'tab.new',generation:3}));assert.equal(state.tabs.length,8);
  assert.ok(!seen.some(s=>s.includes('fixture.invalid')),'diagnostics never include visited URLs');
 }finally{await browser.close();}
});
