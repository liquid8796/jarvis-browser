import test from 'node:test';
import assert from 'node:assert/strict';
test('client detach can resume; IPC loss destroys the profile before replacement can attach', async()=>{
 const {WorkerOwner}=await import('../apps/worker/src/owner.js');
 const events:string[]=[];let next=0;
 const factory=async()=>{const id=++next;return {dead:false,
  async attach(gen:number){events.push('attach '+id+' '+gen);},async detach(){events.push('detach '+id);},
  async close(){await new Promise(r=>setTimeout(r,5));events.push('close '+id);},async command(m:any){events.push('input '+m.seq);}};};
 const owner=new WorkerOwner(factory,()=>{}); const sock={};const p2={};
 await owner.open(sock);await owner.receive(sock,{kind:'attach',sessionId:'S',generation:1});
 await owner.receive(sock,{kind:'detach',sessionId:'S',generation:1});await owner.receive(sock,{kind:'attach',sessionId:'S',generation:2});
 await Promise.all([owner.lost(sock),owner.open(p2),owner.receive(p2,{kind:'attach',sessionId:'S',generation:3})]);
 await owner.receive(sock,{kind:'attach',sessionId:'S',generation:9}).catch(()=>{});
 assert.deepEqual(events,['attach 1 1','detach 1','attach 1 2','close 1','attach 2 3']);await owner.lost(p2);
});
test('session replacement destroys old profile; expiry works while client detached',async()=>{
 const {WorkerOwner}=await import('../apps/worker/src/owner.js');
 let live=0,max=0;const owner=new WorkerOwner(async()=>{live++;max=Math.max(max,live);return{dead:false,async attach(){},async detach(){},async close(){live--;},async command(){}};},()=>{},30);
 const s={};await owner.open(s);await owner.receive(s,{kind:'attach',sessionId:'A',generation:1});
 await owner.receive(s,{kind:'attach',sessionId:'B',generation:1});assert.equal(max,1);
 await owner.receive(s,{kind:'detach',sessionId:'B',generation:1});await new Promise(r=>setTimeout(r,100));assert.equal(live,0);await owner.lost(s);
});
test('queued motion behind a slow page coalesces; clicks keep their order',async()=>{
 const {WorkerOwner}=await import('../apps/worker/src/owner.js');
 const seen:any[]=[];let release!:()=>void;const slow=new Promise<void>(r=>{release=r;});
 let entered!:()=>void;const busy=new Promise<void>(r=>{entered=r;});
 const owner=new WorkerOwner(async()=>({dead:false,async attach(){},async detach(){},async close(){},
  async command(m:any){seen.push(m);if(m.seq===1){entered();await slow;}}}),()=>{});
 const s={};await owner.open(s);await owner.receive(s,{kind:'attach',sessionId:'S',generation:1});
 const at={generation:1,tabId:'t',viewportSeq:0},move=(seq:number,x:number)=>({...at,kind:'pointer',action:'move',x,y:.5,button:'none',buttons:0,clickCount:0,seq});
 const wheel=(seq:number,deltaY:number)=>({...at,kind:'wheel',x:.5,y:.5,deltaX:0,deltaY,seq});
 const jobs=[owner.receive(s,move(1,.1))];await busy;
 for(let i=2;i<=200;i++)jobs.push(owner.receive(s,move(i,i/1000)));
 jobs.push(owner.receive(s,{...at,kind:'pointer',action:'down',x:.2,y:.5,button:'left',buttons:1,clickCount:1,seq:201}));
 for(let i=202;i<=211;i++)jobs.push(owner.receive(s,wheel(i,100)));
 release();await Promise.all(jobs);
 assert.deepEqual(seen.map(m=>m.kind+':'+(m.action??'')+':'+m.seq),['pointer:move:1','pointer:move:200','pointer:down:201','wheel::211']);
 assert.equal(seen[1].x,0.2);assert.equal(seen[3].deltaY,1000);
 await owner.lost(s);
});
