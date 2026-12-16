const encoder=new TextEncoder();
export const withinTextLimit=(value:string)=>value.length<=65536&&encoder.encode(value).byteLength<=65536;
export type CopyOutcome={mode:'manual',text:string}|{mode:'copied'|'empty'|'stale'};
type Writer=(value:Promise<Blob>)=>Promise<void>;

// Capture transient browser activation now, not after the remote round trip.
export async function copyFromGesture(request:()=>Promise<string|null>,current:()=>boolean,write?:Writer):Promise<CopyOutcome>{
  const value=request();
  const blob=value.then(text=>{
    if(!current()||!text||!withinTextLimit(text))throw new Error('No current selection');
    return new Blob([text],{type:'text/plain'});
  });
  // Some browsers reject write() before they observe the promised representation.
  void blob.catch(()=>{});
  let written=false;
  if(write)try{await write(blob);written=true;}catch{/* offer local manual copy instead */}
  const text=await value;
  if(!current())return {mode:'stale'};
  if(!text||!withinTextLimit(text))return {mode:'empty'};
  return written?{mode:'copied'}:{mode:'manual',text};
}
export function browserWriter():Writer|undefined{
  if(!globalThis.isSecureContext||typeof ClipboardItem!=='function'||!navigator.clipboard?.write)return undefined;
  return blob=>navigator.clipboard.write([new ClipboardItem({'text/plain':blob})]);
}

// Remote pages receive pasted images as PNG, the type Chromium reads from the X11 selection.
export const IMAGE_LIMIT=15*1024*1024;
const PNG_SIGNATURE=[0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a];
export class ImageTooLarge extends Error{}
export function clipboardImage(data:Pick<DataTransfer,'items'|'files'>):File|null{
  for(const item of Array.from(data.items??[]))if(item.kind==='file'&&item.type.startsWith('image/')){const file=item.getAsFile();if(file)return file}
  for(const file of Array.from(data.files??[]))if(file.type.startsWith('image/'))return file;
  return null;
}
const isPng=async(blob:Blob)=>{const head=new Uint8Array(await blob.slice(0,8).arrayBuffer());return head.length===8&&PNG_SIGNATURE.every((v,i)=>head[i]===v)};
async function encodePng(bitmap:ImageBitmap,scale:number):Promise<Blob>{
  const width=Math.max(1,Math.round(bitmap.width*scale)),height=Math.max(1,Math.round(bitmap.height*scale));
  if(typeof OffscreenCanvas==='function'){
    const canvas=new OffscreenCanvas(width,height),ctx=canvas.getContext('2d');if(!ctx)throw new Error('canvas');
    ctx.drawImage(bitmap,0,0,width,height);return canvas.convertToBlob({type:'image/png'});
  }
  const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
  const ctx=canvas.getContext('2d');if(!ctx)throw new Error('canvas');ctx.drawImage(bitmap,0,0,width,height);
  return new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('encode')),'image/png'));
}
export async function toPng(blob:Blob):Promise<Blob>{
  if(blob.size>8*IMAGE_LIMIT)throw new ImageTooLarge();
  if(blob.size<=IMAGE_LIMIT&&await isPng(blob))return blob;
  const bitmap=await createImageBitmap(blob);
  try{
    // Oversized screenshots are scaled down instead of refused.
    let scale=1;for(let i=0;i<4;i++){const png=await encodePng(bitmap,scale);if(png.size<=IMAGE_LIMIT)return png;scale*=Math.sqrt(IMAGE_LIMIT/png.size)*0.9}
    throw new ImageTooLarge();
  }finally{bitmap.close()}
}
