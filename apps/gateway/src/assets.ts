import type { FastifyInstance } from 'fastify';
import {readFile,lstat,readdir} from 'node:fs/promises';
import {join,extname} from 'node:path';

const fileTypes=new Map([
 ['.js','text/javascript; charset=utf-8'], ['.css','text/css; charset=utf-8'],
 ['.svg','image/svg+xml'], ['.png','image/png'], ['.webp','image/webp'],
 ['.woff2','font/woff2'], ['.ico','image/x-icon'],
]);
export async function mountAssets(app:FastifyInstance,root:string){
 const assets=new Map<string,{data:Buffer;type:string}>();
 let total=0;
 async function readKnown(path:string){
  const stat=await lstat(path);
  if(!stat.isFile()||stat.size<1||stat.size>4*1024*1024||total+stat.size>16*1024*1024)throw new Error('Invalid built web asset');
  total+=stat.size;
  const buf=await readFile(path);
  if(buf.length!==stat.size)throw new Error('Built web assets changed during startup');
  return buf;
 }
 const html=await readKnown(join(root,'index.html'));
 const folder=join(root,'assets');if(!(await lstat(folder)).isDirectory())throw new Error('Invalid web assets directory');
 for(const entry of await readdir(folder,{withFileTypes:true})){
  const type=fileTypes.get(extname(entry.name));
  if(!type||!entry.isFile()||!/^[a-zA-Z0-9_-]+\.[a-z0-9]+$/.test(entry.name))continue;
  assets.set(entry.name,{type,data:await readKnown(join(folder,entry.name))});
 }
 app.get('/',async(_req,reply)=>reply.type('text/html; charset=utf-8').send(html));
 for(const name of ['jarvis.svg','favicon.ico']){
  const data=await readKnown(join(root,name)).catch(err=>{if(err?.code!=='ENOENT')throw err;return null;});
  if(data)app.get('/'+name,async(_req,reply)=>reply.type(fileTypes.get(extname(name))!).send(data));
 }
 app.get<{Params:{name:string}}>('/assets/:name',async(req,reply)=>{
  const item=assets.get(req.params.name);
  return item?reply.type(item.type).header('Cache-Control','public, max-age=86400').send(item.data):reply.code(404).send();
 });
}
