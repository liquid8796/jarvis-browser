import {randomBytes,scrypt,timingSafeEqual} from 'node:crypto';
import { Buffer } from 'node:buffer';

const scryptOptions={N:65_536,r:8,p:1,maxmem:96*1024*1024};
const OWNER_COOKIE='__Host-jb-owner';
const WINDOW_MS=60_000;
export const IDLE_MS=30*60_000;
function derive(password:string,salt:Buffer):Promise<Buffer>{
 return new Promise((resolve,reject)=>{scrypt(password,salt,32,scryptOptions,(err,result)=>err?reject(err):resolve(result));});
}
export async function hashPassword(password:string):Promise<string>{
 if(Buffer.byteLength(password)<16 || Buffer.byteLength(password)>256) throw new Error('Owner secret must be 16–256 UTF-8 bytes');
 const salt=randomBytes(16);const key=await derive(password,salt);
 return 'scrypt-v1:'+salt.toString('base64url')+':'+key.toString('base64url');
}
export function ownerVerifier(hash:string):(password:string)=>Promise<boolean>{
 const parts=hash.trim().match(/^scrypt-v1:([a-zA-Z0-9_-]{22}):([a-zA-Z0-9_-]{43})$/);
 if(!parts)throw new Error('Invalid owner hash format');
 const salt=Buffer.from(parts[1],'base64url'),key=Buffer.from(parts[2],'base64url');
 return async(password:string)=>Buffer.byteLength(password)<=256 && timingSafeEqual(await derive(password,salt),key);
}
export interface Owner {token:Buffer;id:string;lastUsed:number}
export class OwnerSessions{
 #owner:Owner|null=null;
 constructor(private onEnd:(session:Owner)=>void,private now:()=>number=Date.now){}
 current():Owner|null{
  if(this.#owner && this.now()-this.#owner.lastUsed>=IDLE_MS) this.revoke();
  return this.#owner;
 }
 issue():Owner{
  this.revoke(); return this.#owner={token:randomBytes(32),id:randomBytes(16).toString('hex'),lastUsed:this.now()};
 }
 get(raw:string|undefined):Owner|null{
  const owner=this.current(); if(!owner || !raw) return null;
  const values=raw.split(';').map(x=>x.trim()).filter(x=>x.startsWith(OWNER_COOKIE+'='));
  const value=values.length===1?values[0].slice(OWNER_COOKIE.length+1):'';
  if(!/^[a-zA-Z0-9_-]{43}$/.test(value))return null;
  return timingSafeEqual(owner.token,Buffer.from(value,'base64url'))?owner:null;
 }
 touch(owner:Owner){if(this.current()===owner)owner.lastUsed=this.now();}
 revoke(){if(this.#owner){const old=this.#owner;this.#owner=null;old.token.fill(0);this.onEnd(old);}}
}
export function setOwnerCookie(owner:Owner):string{
 return OWNER_COOKIE+'='+owner.token.toString('base64url')+'; Path=/; HttpOnly; Secure; SameSite=Strict';
}
export const clearOwnerCookie=OWNER_COOKIE+'=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0';

export class LoginLimiter{
 #attempts=new Map<string,{end:number;count:number}>();
 #active=0;
 allow(key:string,now=Date.now()):boolean{
  for(const [k,v] of this.#attempts){if(v.end<=now)this.#attempts.delete(k);}
  if(this.#active>=2 || (!this.#attempts.has(key) && this.#attempts.size>=2048)) return false;
  let item=this.#attempts.get(key);
  if(!item){item={end:now+WINDOW_MS,count:0};this.#attempts.set(key,item);}
  if(item.count>=5)return false;
  item.count++;this.#active++;return true;
 }
 finish(key:string,accepted:boolean){this.#active--;if(accepted)this.#attempts.delete(key);}
}
