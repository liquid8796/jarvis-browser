import type {Packet} from './wire.js';
export interface Focus {generation:number;tabId:string;viewportSeq:number;}
export function matchesFocus(msg:Packet, f:Focus){return msg.generation===f.generation&&msg.tabId===f.tabId&&msg.viewportSeq===f.viewportSeq;}
export function cssPoint(x:number,y:number,w:number,h:number){
 if(!Number.isFinite(x)||!Number.isFinite(y)||x<0||x>1||y<0||y>1||w<1||h<1)throw Error('Invalid pointer coordinates');
 return {x:Math.min(w-1,Math.floor(x*w)),y:Math.min(h-1,Math.floor(y*h))};
}
type Send=(method:string, params:Record<string,unknown>)=>Promise<unknown>;
const special:Record<string,number>={Backspace:8,Tab:9,Enter:13,NumpadEnter:13,ShiftLeft:16,ShiftRight:16,ControlLeft:17,ControlRight:17,AltLeft:18,AltRight:18,MetaLeft:17,MetaRight:17,
 Pause:19,Escape:27,Space:32,PageUp:33,PageDown:34,End:35,Home:36,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Insert:45,Delete:46,ContextMenu:93,
 NumpadMultiply:106,NumpadAdd:107,NumpadSubtract:109,NumpadDecimal:110,NumpadDivide:111,Semicolon:186,Equal:187,Comma:188,Minus:189,Period:190,Slash:191,Backquote:192,
 BracketLeft:219,Backslash:220,BracketRight:221,Quote:222,IntlBackslash:226};
export function vk(code:string){
 if(Object.hasOwn(special,code))return special[code];
 let m;
 if((m=/^Key([A-Z])$/.exec(code)))return m[1].charCodeAt(0);
 if((m=/^Digit([0-9])$/.exec(code)))return 48+Number(m[1]);
 if((m=/^Numpad([0-9])$/.exec(code)))return 96+Number(m[1]);
 if((m=/^F([1-9]|1[0-9]|2[0-4])$/.exec(code)))return 111+Number(m[1]);
 return 0;
}
const printable=/^(?:Key[A-Z]|Digit[0-9]|Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal)|Space|Semicolon|Equal|Comma|Minus|Period|Slash|Backquote|BracketLeft|Backslash|BracketRight|Quote|IntlBackslash)$/;
const oneChar=(t:unknown):t is string=>typeof t==='string'&&[...t].length===1&&!/\p{Cc}/u.test(t);
// Wire mask Alt=1, Control=2, Meta=4, Shift=8. Command/Meta acts as Control on the Linux browser.
export const toCdpModifiers=(m:number)=>(m&~4)|((m&4)?2:0);
// Letter keys follow the owner's keyboard layout like Chrome's accelerators and key codes (AZERTY Ctrl+Z is undo,
// not Ctrl+W). Other scripts, digits and punctuation keep the physical key.
export const shortcutCode=(key:unknown,code:string)=>typeof key==='string'&&/^[a-z]$/i.test(key)?'Key'+key.toUpperCase():code;
const heldButton=(buttons:number)=>buttons&1?'left':buttons&2?'right':buttons&4?'middle':'none';
// Chromium never runs browser accelerators for DevTools key events: they only reach the page, as in Chrome.
// The clipboard keys alone stay on the gesture-scoped clipboard path, so the page never reads a stale X selection.
export function clipboardKey(code:string,mod:number){
 const ctrl=!!(mod&2),shift=!!(mod&8),alt=!!(mod&1);
 if(ctrl&&!alt&&(code==='KeyC'||code==='KeyX'||code==='KeyV'||code==='Insert'))return true;
 return shift&&!ctrl&&!alt&&(code==='Insert'||code==='Delete');
}
// Chrome on Windows runs these after the page had the key and did not cancel it.
export function browserShortcut(code:string,mod:number):string|null{
 const alt=!!(mod&1),ctrl=!!(mod&2),shift=!!(mod&8);
 if(alt&&!ctrl)return shift?null:code==='ArrowLeft'?'back':code==='ArrowRight'?'forward':null;
 if(code==='F5')return ctrl||shift?'hard-reload':'reload';
 if(code==='F3'&&!ctrl)return shift?'find-prev':'find-next';
 if(code==='ContextMenu'||code==='F10'&&shift&&!ctrl)return 'menu';
 if(code==='Escape'&&!ctrl&&!shift)return 'stop';
 if(!ctrl||alt)return null;
 switch(code){
  case 'KeyF':return shift?null:'find';
  case 'KeyG':return shift?'find-prev':'find-next';
  case 'KeyR':return shift?'hard-reload':'reload';
  case 'KeyP':return shift?null:'print';
  case 'KeyS':return shift?null:'save';
  case 'PageDown':return shift?null:'tab-next';
  case 'PageUp':return shift?null:'tab-prev';
 }
 const digit=/^(?:Digit|Numpad)([1-9])$/.exec(code);
 return digit&&!shift?digit[1]==='9'?'tab-last':'tab-'+digit[1]:null;
}
export class ManualInput{
 private keys=new Map<string,{key:string,code:string,windowsVirtualKeyCode:number}>();private pressed=new Set<string>();
 private x=0;private y=0;private mods=0;private composing=false;
 constructor(private send:Send){}
 // width/height are the CSS viewport: the captured frame divided by the page zoom.
 async handle(m:Packet,width:number,height:number,zoom=1){
  if(m.kind==='pointer'||m.kind==='wheel'){
   const {x,y}=cssPoint(m.x,m.y,width,height);this.x=x;this.y=y;
   if(m.modifiers!==undefined&&(!Number.isInteger(m.modifiers)||m.modifiers<0||m.modifiers>15))throw Error('Invalid modifiers');
   const modifiers=m.modifiers===undefined?this.mods:toCdpModifiers(m.modifiers);
   if(m.kind==='wheel'){
    if(![m.deltaX,m.deltaY].every(v=>Number.isFinite(v)&&Math.abs(v)<=10000))throw Error('Invalid wheel');
    // One notch scrolls the same distance on screen at any zoom, as in Chrome.
    const z=Number.isFinite(zoom)&&zoom>0?zoom:1;
    await this.send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:m.deltaX/z,deltaY:m.deltaY/z,modifiers});return;
   }
   if(!['down','up','move'].includes(m.action)||!['left','middle','right','none'].includes(m.button)||!Number.isInteger(m.buttons)||m.buttons<0||m.buttons>7)throw Error('Invalid pointer');
   if(m.action==='down'&&m.button!=='none')this.pressed.add(m.button);if(m.action==='up')this.pressed.delete(m.button);
   // A move must carry the held button, otherwise Chromium never extends a text selection or a drag.
   const button=m.action==='move'?heldButton(m.buttons):m.button;
   await this.send('Input.dispatchMouseEvent',{type:m.action==='down'?'mousePressed':m.action==='up'?'mouseReleased':'mouseMoved',x,y,button,buttons:m.buttons,clickCount:Math.max(0,Math.min(3,m.clickCount||0)),modifiers});return;
  }
  if(m.kind==='composition'||m.kind==='text'){
   if(typeof m.text!=='string'||Buffer.byteLength(m.text)>65536)throw Error('Text exceeds limit');
   if(m.kind==='text'){await this.send('Input.insertText',{text:m.text});this.composing=false;}
   else{if(!Number.isInteger(m.selectionStart)||!Number.isInteger(m.selectionEnd)||m.selectionStart<0||m.selectionEnd<m.selectionStart||m.selectionEnd>m.text.length)throw Error('Invalid composition');
   await this.send('Input.imeSetComposition',{text:m.text,selectionStart:m.selectionStart,selectionEnd:m.selectionEnd});this.composing=!!m.text;}
   return;
  }
  if(m.kind!=='key'||typeof m.code!=='string'||typeof m.key!=='string'||m.code.length>32||m.key.length>32||!Number.isInteger(m.modifiers)||m.modifiers<0||m.modifiers>15||!['down','up'].includes(m.action))throw Error('Invalid key');
  // Positive list of physical keys; OS keys such as PrintScreen or lock keys never pass through.
  if(!vk(m.code))return;
  const mod=toCdpModifiers(m.modifiers),layout=shortcutCode(m.key,m.code);
  if(clipboardKey(layout,mod)&&!(m.action==='up'&&this.keys.has(m.code)))return;
  this.mods=mod;
  const code=m.code.replace(/^Meta/,'Control'), key=/^Meta/.test(m.code)?'Control':m.key;
  const p={key,code,windowsVirtualKeyCode:vk(layout)||vk(m.code)};
  if(m.action==='up'){this.keys.delete(m.code);await this.send('Input.dispatchKeyEvent',{...p,type:'keyUp',modifiers:mod});return;}
  this.keys.set(m.code,p);
  // Printable keys carry their character, so the page sees keydown/keypress/input like a real keystroke
  // (Space scrolls, single-letter app shortcuts work); an IME or AltGr result still arrives as text.
  const text=oneChar(m.text)&&printable.test(m.code)&&!(mod&7)?m.text:undefined;
  const enter=(code==='Enter'||code==='NumpadEnter')&&!(mod&3);
  if(text!==undefined)await this.send('Input.dispatchKeyEvent',{...p,type:'keyDown',modifiers:mod,autoRepeat:!!m.repeat,text,unmodifiedText:text});
  else await this.send('Input.dispatchKeyEvent',{...p,type:enter?'keyDown':'rawKeyDown',modifiers:mod,autoRepeat:!!m.repeat,...(enter?{text:'\r',unmodifiedText:'\r'}:{})});
 }
 async release(){
  const keys=[...this.keys.values()].reverse(),buttons=[...this.pressed],composing=this.composing;this.keys.clear();this.pressed.clear();this.mods=0;this.composing=false;
  for(const p of keys)await this.send('Input.dispatchKeyEvent',{type:'keyUp',...p,modifiers:0}).catch(()=>{});
  for(const button of buttons)await this.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:this.x,y:this.y,button,buttons:0,clickCount:0,modifiers:0}).catch(()=>{});
  if(composing)await this.send('Input.imeSetComposition',{text:'',selectionStart:0,selectionEnd:0}).catch(()=>{});
 }
}
