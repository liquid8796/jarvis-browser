import {BlockList, isIP} from 'node:net';

export type Answer = Readonly<{address:string; family:4|6}>;
export type ResolveAll = (hostname:string)=>Promise<readonly Answer[]>;
export type ApprovedTarget = Readonly<Answer & {hostname:string; port:80|443}>;
export function deny():never { throw new Error('Egress denied'); }

function ranges(spec:string, family:'ipv4'|'ipv6') {
  const list=new BlockList();
  for(const cidr of spec.trim().split(/\s+/)){
    const [ip,length]=cidr.split('/');
    list.addSubnet(ip!,Number(length),family);
  }
  return list;
}
// IANA ipv4/ipv6-special-registry: conservatively exclude special-purpose
// prefixes even when a narrow exception is routable. Azure platform VIP is
// not Internet-destination traffic either. Host-specific IPs are added separately.
const reserved4=ranges(`
  0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16
  168.63.129.16/32 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.31.196.0/24
  192.52.193.0/24 192.88.99.0/24 192.168.0.0/16 192.175.48.0/24 198.18.0.0/15
  198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4
`,'ipv4');
const internal4=ranges('10.0.0.0/8 127.0.0.0/8 172.16.0.0/12 192.168.0.0/16','ipv4');
const internal6=ranges('::1/128 fc00::/7','ipv6');
// Only delegated RIR global-unicast prefixes, not the whole of 2000::/3.
// https://www.iana.org/assignments/ipv6-unicast-address-assignments/
// New allocations safely fail closed until reviewed together with the firewall.
const allocated6=ranges(`
  2001:200::/23 2001:400::/23 2001:600::/23 2001:800::/22 2001:c00::/23
  2001:e00::/23 2001:1200::/23 2001:1400::/22 2001:1800::/23 2001:1a00::/23
  2001:1c00::/22 2001:2000::/19 2001:4000::/23 2001:4200::/23 2001:4400::/23
  2001:4600::/23 2001:4800::/23 2001:4a00::/23 2001:4c00::/23 2001:5000::/20
  2001:8000::/19 2001:a000::/20 2001:b000::/20 2003::/18 2400::/12 2410::/12
  2600::/12 2610::/23 2620::/23 2630::/12 2800::/12 2a00::/12 2a10::/12 2c00::/12
`,'ipv6');
const reserved6=ranges('2001:db8::/32 2620:4f:8000::/48','ipv6');

export function canonicalIp(ip:string):string {
  if(!ip || ip.includes('%') || !isIP(ip))deny();
  return isIP(ip)===4 ? ip : new URL('http://['+ip+']/').hostname.slice(1,-1);
}
export function isInternalEndpoint(ip:string):boolean {
  const addr=canonicalIp(ip);
  return isIP(addr)===4 ? internal4.check(addr,'ipv4') : internal6.check(addr,'ipv6');
}
function ipv6Groups(ip:string) {
  const [left,right]=ip.split('::');
  const l=left ? left.split(':') : [];
  const r=right ? right.split(':') : [];
  return right===undefined ? l : [...l,...Array<string>(8-l.length-r.length).fill('0'),...r];
}
function isIsatap(ip:string) {
  const groups=ipv6Groups(ip);
  return (groups[4]==='0'||groups[4]==='200') && groups[5]==='5efe';
}
type DeniedNetwork = (address:string,family:4|6)=>boolean;
export function compileDeniedCidrs(cidrs:readonly string[]):DeniedNetwork {
  if(cidrs.length>128)deny();
  const v4=new BlockList(),v6=new BlockList();
  for(const cidr of cidrs){
    const pieces=cidr.split('/');
    const [raw,prefixText]=pieces;
    if(pieces.length!==2 || !raw || !prefixText || !/^(0|[1-9][0-9]{0,2})$/.test(prefixText))deny();
    const address=canonicalIp(raw),prefix=Number(prefixText);
    const ipv4=isIP(address)===4;
    const width=ipv4?32:128;
    if(raw!==address || prefix>width)deny();
    const groups=ipv4?address.split('.'):ipv6Groups(address);
    const numeric=groups.reduce((acc,h)=>(acc<<BigInt(ipv4?8:16))|BigInt(parseInt(h,ipv4?10:16)),0n);
    // Reject host bits instead of silently broadening the configured network.
    if((numeric&((1n<<BigInt(width-prefix))-1n))!==0n)deny();
    if(ipv4)v4.addSubnet(address,prefix,'ipv4');else v6.addSubnet(address,prefix,'ipv6');
  }
  return (address,family)=>family===4?v4.check(address,'ipv4'):v6.check(address,'ipv6');
}
export function isGlobalIp(ip:string):boolean {
  const addr=canonicalIp(ip);
  if (isIP(addr)===4) return !reserved4.check(addr,'ipv4');
  return allocated6.check(addr,'ipv6') && !reserved6.check(addr,'ipv6') && !isIsatap(addr);
}
// Parse the original authority, before a URL library can normalize abbreviated,
// octal, integer, userinfo, or escaped input into a different destination.
export function parseAuthority(raw:string,port:80|443,requirePort=false):string {
  if(!raw || raw.length>270 || /[^A-Za-z0-9.:[\]-]/.test(raw))deny();
  const parts=/^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/i.exec(raw);
  if(!parts || (requirePort && !parts[2]) || (parts[2]!==undefined && parts[2]!==String(port)))deny();
  const original=parts[1]!.toLowerCase();
  if(original[0]==='['){
    const ip=original.slice(1,-1);
    if(isIP(ip)!==6)deny();
    return canonicalIp(ip);
  }
  if(isIP(original)===4)return original;
  const host=original.replace(/\.$/,'');
  if(!host.includes('.') || host.length>253 || host.split('.').some(label=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))deny();
  const last=host.split('.').at(-1)!;
  if(/^(?:[0-9]+|0x[0-9a-f]*)$/.test(last) ||
     ['localhost','local','internal','localdomain','home','lan','corp','arpa','invalid','test','example','onion','alt'].includes(last))deny();
  return host;
}

export async function approveDestination(authority:string,port:number,resolveAll:ResolveAll,deniedHostIps:Iterable<string>,
  deniedNetwork:DeniedNetwork=()=>false):Promise<ApprovedTarget>{
  if(port!==80 && port!==443)deny();
  const hostname=parseAuthority(isIP(authority)===6?'['+authority+']':authority,port);
  const denied=new Set(Array.from(deniedHostIps,canonicalIp));
  const f=isIP(hostname);
  const answers:readonly Answer[]= f===4||f===6 ? [{address:hostname,family:f}] : await resolveAll(hostname);
  if(!answers.length || answers.length>128)deny();
  let chosen:Answer|undefined;
  for(const answer of answers){
    const address=canonicalIp(answer.address);
    if(isIP(address)!==answer.family || !isGlobalIp(address) || denied.has(address) || deniedNetwork(address,answer.family))deny();
    chosen??={address,family:answer.family};
  }
  if(!chosen)deny();
  return Object.freeze({hostname,port,...chosen});
}
