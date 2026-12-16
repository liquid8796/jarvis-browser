import { z } from 'zod';

export const INPUT_LIMIT=64*1024;
export const FRAME_LIMIT=2*1024*1024;
export const IPC_LIMIT=3*1024*1024;
// Pasted images travel as PNG: the format Chromium reads from an X11 selection.
export const IMAGE_LIMIT=15*1024*1024;
export const UPLOAD_CHUNK=64*1024;
// The worker IPC must carry one base64 image line plus its JSON envelope.
export const IMAGE_IPC_LIMIT=Math.ceil(IMAGE_LIMIT/3)*4+4096;
const PNG_SIGNATURE=[0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a];
export const isPng=(b:Uint8Array)=>b.length>PNG_SIGNATURE.length&&PNG_SIGNATURE.every((v,i)=>b[i]===v);
// JSON may use six ASCII bytes to carry one control character in a plaintext paste.
export const WIRE_LIMIT=6*INPUT_LIMIT+1024;
const pos=z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const index=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const id=z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/);
const bytes=(max:number)=>z.string().refine(s=>Buffer.byteLength(s,'utf8')<=max);
const dimW=z.number().int().min(1).max(1440),dimH=z.number().int().min(1).max(900);
const common={generation:pos,seq:pos};
const tab={...common,tabId:id};
const input={...tab,viewportSeq:index};
const coords={x:z.number().min(0).max(1),y:z.number().min(0).max(1)};
const boundedDelta=z.number().min(-10_000).max(10_000);
// Same mask as KeyboardEvent modifiers on the wire: Alt=1, Control=2, Meta=4, Shift=8.
const modifiers=z.number().int().min(0).max(15);
const schema=z.discriminatedUnion('kind',[
 z.strictObject({kind:z.literal('navigate'),...tab,url:bytes(4096).min(1)}),
 z.strictObject({kind:z.literal('back'),...tab}),z.strictObject({kind:z.literal('forward'),...tab}),
 z.strictObject({kind:z.literal('reload'),...tab,hard:z.boolean().optional()}),
 z.strictObject({kind:z.literal('stop'),...tab}),
 z.strictObject({kind:z.literal('tab.new'),...common,url:bytes(4096).min(1).optional(),background:z.boolean().optional()}),
 z.strictObject({kind:z.literal('tab.reopen'),...common}),
 z.strictObject({kind:z.literal('tab.activate'),...tab}),z.strictObject({kind:z.literal('tab.close'),...tab}),
 z.strictObject({kind:z.literal('viewport'),...common,width:dimW,height:dimH}),
 z.strictObject({kind:z.literal('zoom'),...tab,action:z.enum(['in','out','reset'])}),
 z.strictObject({kind:z.literal('find'),...tab,query:bytes(1024),forward:z.boolean(),again:z.boolean()}),
 z.strictObject({kind:z.literal('find.stop'),...tab,select:z.boolean()}),
 z.strictObject({kind:z.literal('pointer'),...input,...coords,action:z.enum(['down','up','move']),button:z.enum(['none','left','middle','right']),buttons:z.number().int().min(0).max(7),clickCount:z.number().int().min(0).max(3),modifiers:modifiers.optional()}),
 z.strictObject({kind:z.literal('wheel'),...input,...coords,deltaX:boundedDelta,deltaY:boundedDelta,modifiers:modifiers.optional()}),
 z.strictObject({kind:z.literal('key'),...input,action:z.enum(['down','up']),key:bytes(128),code:bytes(128),modifiers,repeat:z.boolean(),text:bytes(16).min(1).optional()}),
 z.strictObject({kind:z.literal('text'),...input,text:bytes(INPUT_LIMIT)}),
 z.strictObject({kind:z.literal('composition'),...input,text:bytes(INPUT_LIMIT),selectionStart:z.number().int().min(0).max(INPUT_LIMIT),selectionEnd:z.number().int().min(0).max(INPUT_LIMIT)}),
 z.strictObject({kind:z.literal('clipboard.copy'),...input,reqId:id}),
 z.strictObject({kind:z.literal('clipboard.cut'),...input,reqId:id}),
 z.strictObject({kind:z.literal('clipboard.paste'),...input,reqId:id,text:bytes(INPUT_LIMIT),plain:z.boolean().optional()}),
 z.strictObject({kind:z.literal('clipboard.image'),...input,reqId:id,uploadId:id}),
 z.strictObject({kind:z.literal('dialog.reply'),...common,dialogId:id,accept:z.boolean(),promptText:bytes(2048).optional()})
]);
export type ControlMessage=z.infer<typeof schema>;
export function parseControl(value:unknown):ControlMessage{
 const serialized=typeof value==='string'?value:JSON.stringify(value);
 if(!serialized || Buffer.byteLength(serialized)>WIRE_LIMIT) throw new Error('invalid_control_size');
 const msg=schema.parse(typeof value==='string'?JSON.parse(value):value);
 if(msg.kind!=='clipboard.paste' && Buffer.byteLength(serialized)>INPUT_LIMIT) throw new Error('invalid_control_size');
 if(msg.kind==='composition' && (msg.selectionStart>msg.selectionEnd || msg.selectionEnd>msg.text.length)) throw new Error('invalid_composition');
 return msg;
}

const frameSchema=z.strictObject({generation:pos,tabId:id,viewportSeq:index,frameSeq:pos,width:dimW,height:dimH});
export type FrameHeader=z.infer<typeof frameSchema>;
export function encodeFrame(header:FrameHeader,jpeg:Buffer):Buffer{
 if(jpeg.length<4 || jpeg.length>FRAME_LIMIT || jpeg[0]!==255 || jpeg[1]!==216 ||
    jpeg.at(-2)!==255 || jpeg.at(-1)!==217) throw new Error('invalid_frame');
 frameSchema.parse(header);
 const prefix=Buffer.from(JSON.stringify(header),'utf8');
 const number=Buffer.alloc(4);number.writeUInt32BE(prefix.length);
 return Buffer.concat([number,prefix,jpeg]);
}

// Owner image upload: binary control message = u32 header length + JSON header + bytes.
const uploadSchema=z.strictObject({uploadId:id,index,total:pos.max(Math.ceil(IMAGE_LIMIT/1024)),size:pos.max(IMAGE_LIMIT)});
export type UploadHeader=z.infer<typeof uploadSchema>;
export function decodeUploadChunk(data:Buffer):{header:UploadHeader;bytes:Buffer}{
 if(data.length<6 || data.length>4+512+UPLOAD_CHUNK) throw new Error('invalid_upload');
 const len=data.readUInt32BE(0);
 if(len<2 || len>512 || 4+len>=data.length) throw new Error('invalid_upload');
 const header=uploadSchema.parse(JSON.parse(data.subarray(4,4+len).toString('utf8')));
 const bytes=data.subarray(4+len);
 if(header.index>=header.total || bytes.length>UPLOAD_CHUNK || bytes.length>header.size) throw new Error('invalid_upload');
 return {header,bytes};
}
// Gateway-to-worker form: the completed upload replaces uploadId with the PNG itself.
const workerImage=z.strictObject({kind:z.literal('clipboard.image'),...input,reqId:id,
 png:z.string().min(12).max(Math.ceil(IMAGE_LIMIT/3)*4).regex(/^[A-Za-z0-9+/]+={0,2}$/)});
export function parseWorkerImage(value:unknown){
 const msg=workerImage.parse(value);const png=Buffer.from(msg.png,'base64');
 if(png.length>IMAGE_LIMIT || !isPng(png)) throw new Error('invalid_image');
 return {...msg,png};
}
