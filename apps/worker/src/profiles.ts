import {chmod,lstat,mkdir,mkdtemp,readdir,rm} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
export async function prepareProfiles(base:string){
 if(!isAbsolute(base))throw Error('Absolute private profile root required');
 await mkdir(base,{recursive:true,mode:0o700});const info=await lstat(base);
 if(!info.isDirectory() || (process.getuid&&info.uid!==process.getuid())) throw Error('Unsafe profile root');
 await chmod(base,0o700);
 for(const e of await readdir(base,{withFileTypes:true})){
  // mkdtemp appends six alphanumerics; do not sweep other application data.
  if(e.isDirectory()&&/^profile-[a-zA-Z0-9]{6}$/.test(e.name))await rm(join(base,e.name),{recursive:true,force:true});
 }
}
export async function newProfile(base:string){const p=await mkdtemp(join(base,'profile-'));await chmod(p,0o700);return p;}

