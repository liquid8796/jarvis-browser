import net from 'node:net';
import {IPC_LIMIT} from '../../../packages/protocol/src/index.js';

export type WorkerMessage=Record<string,unknown>;
export interface WorkerTransport {
 send(message:WorkerMessage):boolean;
 onMessage(callback:(message:WorkerMessage)=>void):void;
 onReady?(callback:()=>void):void;
 onLost?(callback:()=>void):void;
 isConnected?():boolean;
 backlog?():number;
 reset?():void;
 close():void;
}
// A busy worker is not a lost worker: queue behind it and let the caller shed motion input.
const HARD_BACKLOG=64*1024*1024;
export class WorkerClient implements WorkerTransport{
 #socket:net.Socket|null=null;
 #retry:ReturnType<typeof setTimeout>|null=null;
 #connected=false;
 #closed=false;
 #message:(v:WorkerMessage)=>void=()=>{};
 #ready=()=>{};
 #lost=()=>{};
 constructor(private path:string){this.connect();}
 connect(){
  if(this.#closed)return;
  const socket=net.createConnection({path:this.path});this.#socket=socket;
  let pieces:Buffer[]=[];let size=0;
  socket.on('connect',()=>{this.#connected=true;this.#ready();});
  socket.on('error',()=>{socket.destroy();});
  socket.on('close',()=>{
   const connected=this.#connected;this.#connected=false;this.#socket=null;if(connected)this.#lost();
   if(!this.#closed){this.#retry=setTimeout(()=>this.connect(),600);this.#retry.unref();}
  });
  socket.on('data',(chunk:Buffer)=>{
   let start=0;
   for(let j=0;j<chunk.length;j++){
    if(chunk[j]!==10)continue;
    const part=chunk.subarray(start,j);size+=part.length;
    if(size>IPC_LIMIT){socket.destroy();return;}
    pieces.push(part); const line=Buffer.concat(pieces,size);start=j+1;pieces=[];size=0;
    try{const data:unknown=JSON.parse(line.toString('utf8'));if(data && typeof data==='object' && !Array.isArray(data))this.#message(data as WorkerMessage);}
    catch{socket.destroy();return;}
   }
   if(start<chunk.length){
    const tail=chunk.subarray(start);size+=tail.length;
    if(size>IPC_LIMIT || pieces.length>4096){socket.destroy();return;}
    pieces.push(tail);
   }
  });
 }
 isConnected(){return this.#connected;}
 backlog(){return this.#socket?.writableLength??0;}
 onMessage(callback:(message:WorkerMessage)=>void){this.#message=callback;}
 onReady(callback:()=>void){this.#ready=callback;if(this.#connected)callback();}
 onLost(callback:()=>void){this.#lost=callback;}
 send(message:WorkerMessage){
  if(!this.#connected || !this.#socket?.writable || this.#socket.writableLength>HARD_BACKLOG) return false;
  this.#socket.write(JSON.stringify(message)+'\n');return true;
 }
 reset(){this.#socket?.destroy();}
 close(){this.#closed=true;if(this.#retry)clearTimeout(this.#retry);this.#socket?.destroy();}
}
