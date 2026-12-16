// Gateway is the authenticated controller. Recheck bounds and never forward arbitrary CDP.
export type Packet = Record<string, any>;
export function validAttach(v: unknown): v is {kind:'attach';sessionId:string;generation:number} {
  if(!v || typeof v !== 'object')return false;
  const m=v as Packet;
  return m.kind==='attach' && typeof m.sessionId==='string' && m.sessionId.length>0 && m.sessionId.length<=256 &&
    Number.isSafeInteger(m.generation) && m.generation>=1;
}
export class LineReader {
  private chunks: Buffer[]=[]; private size=0;
  constructor(private consume:(value:Packet)=>void,private limit=3*1024*1024){}
  push(chunk:Buffer){
    let pos=0;while(pos<chunk.length){
      const end=chunk.indexOf(10,pos); const part=chunk.subarray(pos,end===-1?chunk.length:end);
      if(this.size+part.length>this.limit)throw Error('IPC line too long');
      if(part.length){this.size+=part.length;this.chunks.push(part);}
      if(end===-1)return;
      const value=JSON.parse(Buffer.concat(this.chunks,this.size).toString('utf8'));
      if(!value || Array.isArray(value)||typeof value!=='object')throw Error('Invalid IPC line');
      this.chunks=[];this.size=0;this.consume(value);pos=end+1;
    }
  }
}

