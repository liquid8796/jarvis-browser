import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
const origin='https://jarvis.example.test';
async function gateway(){
 const {makeGateway}=await import('../apps/gateway/src/app.js');
 const {hashPassword}=await import('../apps/gateway/src/auth.js');
 const gw=await makeGateway({origin,ownerHash:await hashPassword('fixed-test-long-password'),worker:{send:()=>true,onMessage:()=>{},close:()=>{}},disableAssets:true});
 const base=await gw.listen({host:'127.0.0.1',port:0});
 return {gw,base,ws:base.replace(/^http/,'ws')};
}
async function expectWsStatus(url:string,status:number,headers:{[key:string]:string}={}){
 await new Promise<void>((resolve,reject)=>{const ws=new WebSocket(url,{headers});
  ws.once('error',reject);
  ws.once('unexpected-response',(_req,res)=>{res.resume(); try {assert.equal(res.statusCode,status);resolve()} catch(e){reject(e)} });
  ws.once('open',()=>{ws.close();reject(new Error('Unexpected socket upgrade'))});
 });
}
test('deny unauthenticated or cross-origin upgrades on both channels, revoke at logout',async(t)=>{
 const {gw,ws}=await gateway(); t.after(async()=>{await gw.close()});
 await expectWsStatus(ws+'/ws/control',401,{Origin:origin});
 await expectWsStatus(ws+'/ws/frames?generation=1',401,{Origin:origin});
 const denied=await gw.inject({method:'POST',url:'/api/login',headers:{origin:'https://other.example.test'},payload:{password:'fixed-test-long-password'}});
 assert.equal(denied.statusCode,403);
 const login=await gw.inject({method:'POST',url:'/api/login',headers:{origin},payload:{password:'fixed-test-long-password'}});
 assert.equal(login.statusCode,200);
 const cookie=String(login.headers['set-cookie']);assert.match(cookie,/HttpOnly/);assert.match(cookie,/Secure/);assert.match(cookie,/SameSite=Strict/);
 const headers={Origin:origin,Cookie:cookie.split(';')[0]};
 await expectWsStatus(ws+'/ws/control',403,{...headers,Origin:'https://other.example.test'});
 const control=new WebSocket(ws+'/ws/control',{headers}); const [raw]=await once(control,'message'); const hello=JSON.parse(String(raw)); assert.equal(hello.kind,'hello');
 const frames=new WebSocket(ws+'/ws/frames?generation='+hello.generation,{headers});await once(frames,'open');
 const closed1=once(control,'close');const closed2=once(frames,'close');
 const out=await gw.inject({method:'POST',url:'/api/logout',headers:{origin,cookie:headers.Cookie}});
 assert.equal(out.statusCode,204);
 await Promise.all([closed1,closed2]);
 await expectWsStatus(ws+'/ws/control',401,headers);
});
test('limits repeated unsuccessful password checks',async(t)=>{
 const {gw}=await gateway();t.after(async()=>{await gw.close()});
 for(let i=0;i<5;i++)assert.equal((await gw.inject({method:'POST',url:'/api/login',headers:{origin},payload:{password:'incorrect'}})).statusCode,401);
 assert.equal((await gw.inject({method:'POST',url:'/api/login',headers:{origin},payload:{password:'fixed-test-long-password'}})).statusCode,429);
});
