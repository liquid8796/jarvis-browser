import {Resolver} from 'node:dns/promises';
import {isIP} from 'node:net';
import {deny,isGlobalIp,type Answer,type ResolveAll} from './policy.ts';

type AddressQueries={resolve4:(host:string)=>Promise<string[]>;resolve6:(host:string)=>Promise<string[]>};
async function query(getRecords:()=>Promise<string[]>,family:4|6):Promise<Answer[]>{
  try{return (await getRecords()).map(address=>({address,family}));}
  catch(error){
    // NXDOMAIN conflicting with a successful companion query, timeout, SERVFAIL,
    // malformed reply, etc. must NOT be mistaken for an empty record type.
    if((error as NodeJS.ErrnoException)?.code==='ENODATA')return [];
    return deny();
  }
}
export async function collectDnsAnswers(name:string,r:AddressQueries):Promise<Answer[]>{
  const [a,aaaa]=await Promise.all([query(()=>r.resolve4(name),4),query(()=>r.resolve6(name),6)]);
  return [...a,...aaaa];
}
export function makeResolver(servers:readonly string[]):ResolveAll{
  if(!servers.length || servers.length>3 || servers.some(s=>isIP(s)!==4||!isGlobalIp(s)))deny();
  const fixed=[...servers];
  return async hostname=>{
    const r=new Resolver({timeout:1500,tries:2});
    r.setServers(fixed);
    const timer=setTimeout(()=>r.cancel(),4500);
    timer.unref();
    try{return await collectDnsAnswers(hostname+'.',r);}
    finally{clearTimeout(timer);r.cancel();}
  };
}
