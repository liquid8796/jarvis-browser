import { test, expect, type Page, type Browser, type WebSocketRoute } from '@playwright/test';
import { createServer as viteServer, type ViteDevServer } from 'vite';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';

// Client-side QA can use the system's own browser; server runtime remains pinned.
test.use({channel:process.env.JARVIS_TEST_BROWSER_CHANNEL || (process.platform==='win32'&&existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')?'chrome':undefined),launchOptions:{chromiumSandbox:true}});
test.use({viewport:{width:1440,height:900}});

let vite:ViteDevServer, fixture:Server, origin:string, fixtureOrigin:string;
test.beforeAll(async()=>{
  const document=await readFile(resolve('fixtures/owned-site/composer.html'));
  fixture=createServer((_req,res)=>{res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'});res.end(document)});
  await new Promise<void>(r=>fixture.listen(0,'127.0.0.1',r));
  fixtureOrigin='http://127.0.0.1:'+(fixture.address() as AddressInfo).port;
  vite=await viteServer({configFile:false,root:resolve('apps/web'),server:{host:'127.0.0.1',port:0,hmr:false},esbuild:{jsx:'automatic'}});
  await vite.listen();origin='http://127.0.0.1:'+(vite.httpServer!.address() as AddressInfo).port;
});
test.afterAll(async()=>{if(vite)await vite.close();if(fixture)await new Promise<void>(r=>fixture.close(()=>r()))});

type Hook=(m:any,tab:any)=>Record<string,unknown>[]|void|Promise<Record<string,unknown>[]|void>;
async function bridge(page:Page,browser:Browser,hook?:Hook) {
  // A second, isolated Chromium page is the fixture renderer. Nothing is fetched by the client from this origin.
  const remote=await browser.newPage({viewport:{width:800,height:500}});
  await remote.goto(fixtureOrigin);const requests:string[]=[]; const commands:any[]=[];
  page.on('request',r=>requests.push(r.url()));let generation=0,width=800,height=500,vp=1,seq=0;
  let ctrl:WebSocketRoute|undefined,frames:WebSocketRoute|undefined,active='a',next=1,auth=false;
  const frameGenerations:string[]=[];
  let tabs=[{id:'a',title:'Owned composer',url:fixtureOrigin,canBack:false,canForward:false,loading:false,error:null}];
  const state=()=>ctrl?.send(JSON.stringify({kind:'state',generation,activeTabId:active,tabs,viewportSeq:vp,width,height,dialog:null}));
  let busy=false;
  const sendFrame=async()=>{if(!frames||busy||remote.isClosed())return;busy=true;
    try{const g=generation,t=active,v=vp,w=width,h=height;
      const jpeg=await remote.screenshot({type:'jpeg',quality:45});if(!frames||remote.isClosed())return;
      const header=Buffer.from(JSON.stringify({generation:g,tabId:t,viewportSeq:v,frameSeq:++seq,width:w,height:h}));
      const prefix=Buffer.alloc(4);prefix.writeUInt32BE(header.byteLength);frames.send(Buffer.concat([prefix,header,jpeg]));
    }catch{/* stream closes with page */}finally{busy=false}
  };
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/login'){auth=true;}if(path==='/api/logout'){auth=false;}
    await route.fulfill({json:{authenticated:auth}});
  });
  let queue=Promise.resolve();
  await page.routeWebSocket('**/ws/control',ws=>{
    ctrl=ws;generation++;ws.send(JSON.stringify({kind:'hello',generation})); state();
    ws.onMessage(data=>{const m=JSON.parse(String(data));commands.push(m);queue=queue.then(async()=>{
      if(remote.isClosed())return;
      const tab=tabs.find(t=>t.id===active)!;
      if(m.kind==='viewport'){width=m.width;height=m.height;vp++;await remote.setViewportSize({width,height});}
      if(m.kind==='tab.new'){const id='t'+(++next);tabs.push({...tab,id,title:'New fixture',url:m.url||'about:blank'});if(!m.background)active=id;}
      if(m.kind==='tab.activate')active=m.tabId;
      if(m.kind==='tab.close'){tabs=tabs.filter(t=>t.id!==m.tabId);active=tabs[0]!.id;}
      if(m.kind==='navigate'){tab.url=m.url;tab.canBack=true;}
      if(m.kind==='back'){tab.url=fixtureOrigin;tab.canBack=false;tab.canForward=true;}
      if(m.kind==='forward'){tab.url='https://owned.invalid/article';tab.canForward=false;tab.canBack=true;}
      if(m.kind==='pointer'){await remote.mouse.move(m.x*width,m.y*height);if(m.action==='down')await remote.mouse.down({button:m.button,clickCount:m.clickCount});if(m.action==='up')await remote.mouse.up({button:m.button,clickCount:m.clickCount});}
      if(m.kind==='wheel')await remote.mouse.wheel(m.deltaX,m.deltaY);
      if(m.kind==='text'||m.kind==='clipboard.paste')await remote.keyboard.insertText(m.text);
      if(m.kind==='key'){const k=m.key;const shift=(m.modifiers&8)!==0;if(shift&&m.action==='down')await remote.keyboard.down('Shift');await remote.keyboard[m.action==='down'?'down':'up'](k);if(shift&&m.action==='up')await remote.keyboard.up('Shift');}
      if(m.kind==='clipboard.copy')ws.send(JSON.stringify({kind:'clipboardResult',generation,reqId:m.reqId,text:await remote.evaluate(()=>getSelection()?.toString()||null)}));
      // Worker UI notices (menus, find results, shortcut answers) for the current tab and view.
      for(const e of (await hook?.(m,tab))||[])ws.send(JSON.stringify({generation,tabId:active,viewportSeq:vp,...e}));
      ws.send(JSON.stringify({kind:'ack',seq:m.seq,generation}));state();await sendFrame();
    }).catch(()=>{})});
  });
  await page.routeWebSocket('**/ws/frames*',ws=>{frameGenerations.push(new URL(ws.url()).searchParams.get('generation')||'');frames=ws;void sendFrame()});
  const timer=setInterval(()=>void sendFrame(),300);
  await page.goto(origin);await expect(page.getByLabel('Mật khẩu',{exact:true})).toBeVisible();
  await page.screenshot({path:test.info().outputPath('owner-access.png')});
  await page.getByLabel('Mật khẩu',{exact:true}).fill('fixture');await page.getByRole('button',{name:'Mở trình duyệt'}).click();
  await expect(page.locator('canvas')).toHaveAttribute('data-ready','true');
  await expect.poll(()=>commands.some(x=>x.kind==='viewport')).toBe(true);
  await expect.poll(async()=>Number(await page.locator('canvas').getAttribute('width'))===remote.viewportSize()!.width).toBe(true);
  return {remote,requests,commands,frameGenerations,disconnectFrames:()=>{const old=frames;frames=undefined;void old?.close({code:1012});},bumpViewport:()=>{vp++;state()},disconnect:(code=1012)=>{if(code===4401)auth=false;ctrl?.close({code});},generation:()=>generation,
    async dispose(){clearInterval(timer);await queue;await remote.close();}};
}
test('owned streaming composer receives Unicode, Shift+Enter, Enter, paste and wheel without client target requests',async({page,browser})=>{
  const s=await bridge(page,browser);try{
    const surface=page.locator('canvas');
    const center=await s.remote.locator('#composer').boundingBox();const bounds=await surface.boundingBox();
    const rv=s.remote.viewportSize()!;const scale=Math.min(bounds!.width/rv.width,bounds!.height/rv.height);
    await surface.click({position:{x:(bounds!.width-rv.width*scale)/2+(center!.x+20)*scale,y:(bounds!.height-rv.height*scale)/2+(center!.y+18)*scale}});
    await page.keyboard.insertText('Chào bạn');await page.keyboard.press('Shift+Enter');await page.keyboard.insertText('Dòng hai');
    await expect(s.remote.locator('#composer')).toHaveValue('Chào bạn\nDòng hai');
    await page.keyboard.press('Enter');await expect(s.remote.locator('#result')).toContainText('Chào bạn');
    // A synthetic paste payload stays inside the fixture: do not modify the machine's clipboard.
    await page.locator('.keyboard-receiver').evaluate(el=>{const data=new DataTransfer();data.setData('text/plain','Văn bản dán');el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}))});
    await expect(s.remote.locator('#composer')).toHaveValue('Văn bản dán');expect(s.commands.filter(m=>m.kind==='clipboard.paste')).toHaveLength(1);
    await expect(s.remote.locator('#stream li')).toHaveCount(8);
    await page.screenshot({path:test.info().outputPath('workspace-desktop.png')});
    await page.mouse.wheel(0,450);await expect.poll(()=>s.commands.some(x=>x.kind==='wheel')).toBe(true);
    expect(s.requests.every(u=>new URL(u).origin===origin)).toBe(true);
  }finally{await s.dispose()}
});
test('tab and navigation controls, latest committed location and bounded reconnect',async({page,browser})=>{
  const s=await bridge(page,browser);try{
    await page.getByLabel('Địa chỉ',{exact:true}).fill('owned.invalid/article');await page.getByRole('button',{name:'Đi tới địa chỉ'}).click();
    await expect.poll(()=>s.commands.some(x=>x.kind==='navigate'&&x.url==='https://owned.invalid/article')).toBe(true);
    await page.getByLabel('Quay lại',{exact:true}).click(); await expect(page.getByLabel('Địa chỉ',{exact:true})).toHaveValue(fixtureOrigin);
    await page.getByLabel('Tiến tới',{exact:true}).click();await page.getByLabel('Tải lại',{exact:true}).click();
    // The mouse's Back button goes back in the remote tab, not in the Jarvis page itself.
    await page.locator('canvas').dispatchEvent('mouseup',{button:3,bubbles:true,cancelable:true});
    await expect.poll(()=>s.commands.filter(x=>x.kind==='back').length).toBe(2);
    await page.getByLabel('Tab mới',{exact:true}).click();await expect(page.getByRole('tab',{name:'New fixture'})).toBeVisible();
    await page.getByRole('tab',{name:'Owned composer'}).click();
    const prev=s.generation();s.disconnect();await expect.poll(s.generation).toBeGreaterThan(prev);
    await expect(page.locator('canvas')).toHaveAttribute('data-ready','true');
    expect(s.commands.filter(c=>c.kind==='navigate')).toHaveLength(1);
  }finally{await s.dispose()}
});
test('drag selects fixture text; denied clipboard falls back and navigation discards a pending paste',async({page,browser})=>{
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{readText:()=>Promise.reject(new Error('denied')),write:()=>Promise.reject(new Error('denied'))}}));
  const s=await bridge(page,browser);try{
    const h=await s.remote.locator('h1').boundingBox(),b=await page.locator('canvas').boundingBox(),rv=s.remote.viewportSize()!;
    const scale=Math.min(b!.width/rv.width,b!.height/rv.height),left=b!.x+(b!.width-rv.width*scale)/2,top=b!.y+(b!.height-rv.height*scale)/2;
    const y=top+(h!.y+h!.height/2)*scale;await page.mouse.move(left+(h!.x+1)*scale,y);await page.mouse.down();await page.mouse.move(left+(h!.x+135)*scale,y,{steps:5});await page.mouse.up();
    await expect.poll(()=>s.remote.evaluate(()=>getSelection()?.toString().length||0)).toBeGreaterThan(1);
    await page.getByRole('button',{name:'Sao chép từ trang'}).click();await expect(page.getByRole('dialog')).toContainText('Sao chép thủ công');
    expect((await page.getByRole('textbox',{name:'Văn bản'}).inputValue()).length).toBeGreaterThan(1);
    await page.getByRole('button',{name:'Đóng',exact:true}).click(); await page.getByRole('button',{name:'Dán vào trang',exact:true}).click();
    await page.getByRole('textbox',{name:'Văn bản'}).fill('will not be delivered'); s.bumpViewport();await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.commands.filter(x=>x.kind==='clipboard.paste')).toHaveLength(0);
  }finally{await s.dispose()}
});
test('a revoked controller goes back to owner login; a superseded controller waits for manual takeover',async({page,browser})=>{
  const s=await bridge(page,browser);try{const initial=s.generation();s.disconnect(4409);
    await expect(page.getByRole('heading',{name:'Phiên này đã dừng'})).toBeVisible();
    expect(s.generation()).toBe(initial);await page.getByRole('button',{name:'Kết nối lại'}).click();
    await expect.poll(s.generation).toBeGreaterThan(initial);s.disconnect(4401);
    await expect(page.getByRole('button',{name:'Mở trình duyệt'})).toBeVisible();
  }finally{await s.dispose()}
});
test('recovering a frames-only failure keeps the controller generation and does not replay navigation',async({page,browser})=>{
  const s=await bridge(page,browser);try{
    const controller=s.generation();
    await page.getByLabel('Địa chỉ',{exact:true}).fill('owned.invalid/article');
    await page.getByRole('button',{name:'Đi tới địa chỉ'}).click();
    await expect.poll(()=>s.commands.filter(x=>x.kind==='navigate').length).toBe(1);
    s.disconnectFrames();
    await expect.poll(()=>s.frameGenerations.length).toBe(2);
    expect(s.frameGenerations).toEqual([String(controller),String(controller)]);
    expect(s.generation()).toBe(controller);
    await expect(page.locator('canvas')).toHaveAttribute('data-ready','true');
    await page.getByRole('button',{name:'Tải lại'}).click();
    await expect.poll(()=>s.commands.filter(x=>x.kind==='reload').length).toBe(1);
    expect(s.commands.filter(x=>x.kind==='navigate')).toHaveLength(1);
    expect(s.commands.at(-1)?.generation).toBe(controller);
  }finally{await s.dispose()}
});
test('real canvas coalesces a high-rate mouse drag without losing its final position or sending a late move',async({page,browser})=>{
  const s=await bridge(page,browser);try{
    const surface=page.locator('canvas'),box=(await surface.boundingBox())!;
    const start={x:Math.round(box.x+box.width*.3),y:Math.round(box.y+box.height*.45)};
    const finish={x:Math.round(box.x+box.width*.6),y:start.y+2};
    await page.mouse.move(start.x,start.y); await page.mouse.down();
    await expect.poll(()=>s.commands.filter(x=>x.kind==='pointer'&&x.action==='down').length).toBe(1);
    await surface.evaluate((el,{start,finish})=>{
      // Browser events on the actual canvas, within one event loop turn. Playwright's
      // per-move round trips pace input below the gateway's 240/s quota.
      for(let i=1;i<=500;i++)el.dispatchEvent(new PointerEvent('pointermove',{
        pointerId:1,pointerType:'mouse',isPrimary:true,bubbles:true,buttons:1,
        clientX:start.x+(finish.x-start.x)*i/500,clientY:finish.y
      }));
    },{start,finish});
    await page.mouse.move(finish.x,finish.y);await page.mouse.up();
    await expect.poll(()=>s.commands.filter(x=>x.kind==='pointer'&&x.action==='up').length).toBe(1);
    // Allow delayed aggregation to show itself, including any erroneous post-release move.
    await page.waitForTimeout(100);
    const drag=s.commands.filter(x=>x.kind==='pointer');
    const down=drag.findIndex(x=>x.action==='down'),up=drag.findIndex(x=>x.action==='up');
    expect(drag.slice(down+1,up).filter(x=>x.action==='move').length).toBeLessThan(240);
    expect(drag.slice(down+1,up).filter(x=>x.action==='move').length).toBeGreaterThan(0);
    expect(drag[up].x).toBeCloseTo(.6,1);
    expect(drag.slice(up+1).some(x=>x.action==='move')).toBe(false);
  }finally{await s.dispose()}
});
test('Chrome-like workspace: collapsible header, page context menu, find bar and Ctrl+wheel zoom',async({page,browser})=>{
  let pageFind=false;
  const s=await bridge(page,browser,(m,tab)=>{
    if(m.kind==='pointer'&&m.action==='down'&&m.button==='right')return [{kind:'contextMenu',x:.5,y:.5,link:{url:'https://owned.invalid/next',text:'Next'}}];
    if(m.kind==='key'&&m.action==='down'&&m.code==='KeyF'&&m.modifiers===2){
      // A site with its own search box answers late, after the owner has started typing into our bar.
      if(pageFind)return new Promise(r=>setTimeout(()=>r([{kind:'shortcut',command:'find',taken:true}]),700));
      return [{kind:'shortcut',command:'find',taken:false}];
    }
    if(m.kind==='find')return [{kind:'findResult',query:m.query,matches:3,active:m.again?2:1}];
    if(m.kind==='wheel'&&m.modifiers&2)tab.zoom=1.1;
    if(m.kind==='zoom'&&m.action==='reset')tab.zoom=1;
  });try{
    const surface=page.locator('canvas'),before=(await surface.boundingBox())!.height;
    await page.getByRole('button',{name:'Thu gọn thanh tiêu đề',exact:true}).click();
    await expect(page.locator('header.mast')).toHaveCount(0);
    await expect.poll(async()=>(await surface.boundingBox())!.height).toBeGreaterThan(before+40);
    await expect.poll(()=>s.commands.filter(x=>x.kind==='viewport').at(-1)?.height).toBeGreaterThan(500);
    await page.screenshot({path:test.info().outputPath('header-collapsed.png')});
    await page.reload();await expect(surface).toHaveAttribute('data-ready','true');await expect(page.locator('header.mast')).toHaveCount(0);
    await page.getByRole('button',{name:'Mở rộng thanh tiêu đề',exact:true}).click();await expect(page.locator('header.mast')).toBeVisible();

    await surface.click({button:'right'});
    const menu=page.getByRole('menu');await expect(menu).toBeVisible();
    await page.screenshot({path:test.info().outputPath('context-menu.png')});
    await menu.getByRole('menuitem',{name:'Mở đường liên kết trong thẻ mới'}).click();await expect(menu).toHaveCount(0);
    await expect.poll(()=>s.commands.some(x=>x.kind==='tab.new'&&x.url==='https://owned.invalid/next'&&x.background===true)).toBe(true);

    await page.keyboard.press('Control+f');
    const find=page.getByRole('textbox',{name:'Tìm trong trang'});await expect(find).toBeFocused();
    await find.pressSequentially('việt');await expect(page.locator('.find-count')).toHaveText('1/3');
    await find.press('Enter');await expect(page.locator('.find-count')).toHaveText('2/3');
    await find.press('Escape');await expect(find).toHaveCount(0);
    const finds=s.commands.filter(x=>x.kind==='find');
    expect(finds.at(-2)).toMatchObject({query:'việt',again:false});expect(finds.at(-1)).toMatchObject({query:'việt',again:true});
    expect(s.commands.filter(x=>x.kind==='find.stop').map(x=>x.select)).toEqual([true]);
    pageFind=true;
    await page.keyboard.press('Control+f');await expect(find).toBeFocused();await find.pressSequentially('abc');
    await expect(find).toHaveCount(0);
    await expect.poll(()=>s.commands.some(x=>x.kind==='text'&&x.text==='abc')).toBe(true);
    expect(s.commands.filter(x=>x.kind==='find.stop').map(x=>x.select)).toEqual([true,false]);

    await surface.hover();await page.keyboard.down('Control');await page.mouse.wheel(0,-100);await page.keyboard.up('Control');
    const chip=page.getByRole('button',{name:'Thu phóng: 110%'});await expect(chip).toBeVisible();
    await chip.click();await page.getByRole('dialog',{name:'Thu phóng'}).getByRole('button',{name:'Đặt lại'}).click();
    await expect(chip).toHaveCount(0);expect(s.commands.some(x=>x.kind==='zoom'&&x.action==='reset')).toBe(true);
  }finally{await s.dispose()}
});
test.describe('compact touch workspace',()=>{
  test.use({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
  test('touch tap and page fit',async({page,browser})=>{
    const s=await bridge(page,browser);try{
      await page.locator('canvas').tap();await expect.poll(()=>s.commands.filter(x=>x.kind==='pointer'&&x.action==='up').length).toBe(1);
      const box=await page.locator('canvas').boundingBox();const px=box!.x+box!.width/2,py=box!.y+box!.height*.6;
      const touch=await page.context().newCDPSession(page);
      await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:px,y:py}]});await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:px,y:py-70}]});await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await touch.detach();
      await expect.poll(()=>s.commands.some(x=>x.kind==='wheel'&&x.deltaY>0)).toBe(true);
      await page.screenshot({path:test.info().outputPath('workspace-mobile.png')});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    }finally{await s.dispose()}
  });
});
