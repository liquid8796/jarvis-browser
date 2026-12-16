import {isIP} from 'node:net';
export function manualUrl(raw:unknown):string{
 if(typeof raw!=='string'||!raw.trim()||raw.length>8192)throw Error('Invalid address');
 const x=raw.trim(); if(/[\\\s\u0000-\u001f\u007f]/.test(x)||x.startsWith('/')||x.startsWith('.'))throw Error('Invalid address');
 const u=new URL(/^https?:\/\//i.test(x)?x:'https://'+x);
 if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.port||/[#?]/.test(x[0]??'')||
   (!/^https?:\/\//i.test(x)&&/^[a-z][a-z0-9+.-]*:/i.test(x)&&!/^([\w.-]+):(?:80|443)(?:\/|$)/i.test(x)))throw Error('Only public HTTP(S) addresses are supported');
 const host=u.hostname.replace(/\.$/,'').toLowerCase();
 if(!host || host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||(!host.includes('.')&&!host.includes(':'))||
   (isIP(host)===4&&/^(?:0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(host))||
   /^\[(?:::1\]|::\]|f[cd]|fe[89ab])/.test(host))throw Error('Only public HTTP(S) addresses are supported');
 // The separate proxy plus namespace check resolved IPs and ports for ALL requests.
 return u.href;
}
export const safeVisible = (url:string) => url==='about:blank'||(/^https?:\/\//i.test(url)&&(()=>{try{manualUrl(url);return true;}catch{return false;}})());

