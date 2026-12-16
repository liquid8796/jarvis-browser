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
