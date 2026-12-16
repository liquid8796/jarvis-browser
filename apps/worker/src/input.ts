import type {Packet} from './wire.js';
export interface Focus {generation:number;tabId:string;viewportSeq:number;}
export function matchesFocus(msg:Packet, f:Focus){return msg.generation===f.generation&&msg.tabId===f.tabId&&msg.viewportSeq===f.viewportSeq;}
export function cssPoint(x:number,y:number,w:number,h:number){
 if(!Number.isFinite(x)||!Number.isFinite(y)||x<0||x>1||y<0||y>1||w<1||h<1)throw Error('Invalid pointer coordinates');
 return {x:Math.min(w-1,Math.floor(x*w)),y:Math.min(h-1,Math.floor(y*h))};
}
type Send=(method:string, params:Record<string,unknown>)=>Promise<unknown>;
const special:Record<string,number>={Enter:13,NumpadEnter:13,Backspace:8,Tab:9,Escape:27,Space:32,Home:36,End:35,PageUp:33,PageDown:34,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Delete:46,Insert:45,ShiftLeft:16,ShiftRight:16,ControlLeft:17,ControlRight:17,AltLeft:18,AltRight:18,MetaLeft:17,MetaRight:17};
function vk(code:string){return special[code]??(/^Key[A-Z]$/.test(code)?code.charCodeAt(3):/^Digit[0-9]$/.test(code)?code.charCodeAt(5):0);}
function commandAllowed(code:string,mod:number){
 if(/^F\d+$/.test(code)||code==='ContextMenu'||code==='PrintScreen'||code==='Pause')return false;
 if((mod&1)&&!['AltLeft','AltRight','ControlLeft','ControlRight','ShiftLeft','ShiftRight'].includes(code))return false;
 if((mod&6)&&!['KeyA','KeyZ','KeyY','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','Backspace','Delete','ControlLeft','ControlRight','ShiftLeft','ShiftRight','MetaLeft','MetaRight'].includes(code))return false;
 if((mod&6)&&(mod&8)&&!['KeyZ','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','ControlLeft','ControlRight','ShiftLeft','ShiftRight','MetaLeft','MetaRight'].includes(code))return false;
 if((mod&8)&&['Insert','Delete','Escape'].includes(code))return false;
 return true;
}
export class ManualInput{
 private keys=new Map<string,{key:string,code:string,windowsVirtualKeyCode:number}>();private pressed=new Set<string>();
 private x=0;private y=0;private mods=0;private composing=false;
 constructor(private send:Send){}
 async handle(m:Packet,width:number,height:number){
  if(m.kind==='pointer'||m.kind==='wheel'){
   const {x,y}=cssPoint(m.x,m.y,width,height);this.x=x;this.y=y;
   if(m.kind==='wheel'){
    if(![m.deltaX,m.deltaY].every(v=>Number.isFinite(v)&&Math.abs(v)<=10000))throw Error('Invalid wheel');
    await this.send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:m.deltaX,deltaY:m.deltaY,modifiers:this.mods});return;
   }
   if(!['down','move','up'].includes(m.action)||!['left','middle','right','none'].includes(m.button)||!Number.isInteger(m.buttons)||m.buttons<0||m.buttons>7)throw Error('Invalid pointer');
   if(m.action==='down'&&m.button!=='none')this.pressed.add(m.button);if(m.action==='up')this.pressed.delete(m.button);
   await this.send('Input.dispatchMouseEvent',{type:m.action==='down'?'mousePressed':m.action==='up'?'mouseReleased':'mouseMoved',x,y,button:m.button,buttons:m.buttons,clickCount:Math.max(0,Math.min(3,m.clickCount||0)),modifiers:this.mods});return;
  }
  if(m.kind==='composition'||m.kind==='text'){
   if(typeof m.text!=='string'||Buffer.byteLength(m.text)>65536)throw Error('Text exceeds limit');
   if(m.kind==='text'){await this.send('Input.insertText',{text:m.text});this.composing=false;}
   else{if(!Number.isInteger(m.selectionStart)||!Number.isInteger(m.selectionEnd)||m.selectionStart<0||m.selectionEnd<m.selectionStart||m.selectionEnd>m.text.length)throw Error('Invalid composition');
   await this.send('Input.imeSetComposition',{text:m.text,selectionStart:m.selectionStart,selectionEnd:m.selectionEnd});this.composing=!!m.text;}
   return;
  }
  if(m.kind!=='key'||typeof m.code!=='string'||typeof m.key!=='string'||m.code.length>32||m.key.length>32||!Number.isInteger(m.modifiers)||m.modifiers<0||m.modifiers>15||!['down','up'].includes(m.action))throw Error('Invalid key');
  // Use a positive key whitelist; native browser/file/clipboard shortcuts never pass through.
  if(!Object.hasOwn(special,m.code)&&!/^Key[A-Z]$|^Digit[0-9]$|^Numpad[0-9]$|^(?:Comma|Period|Slash|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Backquote)$/.test(m.code))return;
  if(!commandAllowed(m.code,m.modifiers)&&!(m.action==='up'&&this.keys.has(m.code)))return;
  const mod=(m.modifiers&~4)|((m.modifiers&4)?2:0);this.mods=mod;
  const code=m.code.replace(/^Meta/,'Control'), key=/^Meta/.test(m.code)?'Control':m.key;
  const p={key,code,windowsVirtualKeyCode:vk(m.code)};
  if(m.action==='up'){this.keys.delete(m.code);await this.send('Input.dispatchKeyEvent',{...p,type:'keyUp',modifiers:mod});return;}
  this.keys.set(m.code,p);
  const enter=(code==='Enter'||code==='NumpadEnter')&&!(mod&3);
  await this.send('Input.dispatchKeyEvent',{...p,type:enter?'keyDown':'rawKeyDown',modifiers:mod,autoRepeat:!!m.repeat,...(enter?{text:'\r',unmodifiedText:'\r'}:{})});
 }
 async release(){
  const keys=[...this.keys.values()].reverse(),buttons=[...this.pressed],composing=this.composing;this.keys.clear();this.pressed.clear();this.mods=0;this.composing=false;
  for(const p of keys)await this.send('Input.dispatchKeyEvent',{type:'keyUp',...p,modifiers:0}).catch(()=>{});
  for(const button of buttons)await this.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:this.x,y:this.y,button,buttons:0,clickCount:0,modifiers:0}).catch(()=>{});
  if(composing)await this.send('Input.imeSetComposition',{text:'',selectionStart:0,selectionEnd:0}).catch(()=>{});
 }
}
