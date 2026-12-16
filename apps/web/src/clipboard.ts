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
