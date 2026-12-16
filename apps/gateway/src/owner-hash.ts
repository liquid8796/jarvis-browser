import { Buffer } from 'node:buffer';
import { hashPassword } from './auth.js';

// Only accept a single password via stdin. Never accept it in argv/environ.
async function main(){
 let length=0;const bytes:Buffer[]=[];
 for await(const chunk of process.stdin){
  const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
  length+=buf.length;
  if(length>258)throw new Error('Owner secret is too large');
  bytes.push(buf);
 }
 try{
  const text=Buffer.concat(bytes).toString('utf8').replace(/\r?\n$/,'');
  if(/[\r\n\u0000]/.test(text))throw new Error('Expected a single line');
  process.stdout.write(await hashPassword(text)+'\n');
 }finally{for(const part of bytes)part.fill(0);}
}
main().catch(()=>{process.stderr.write('Cannot hash owner secret; use 16–256 UTF-8 bytes on one line.\n');process.exitCode=1;});
