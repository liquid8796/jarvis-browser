import { withinTextLimit } from './clipboard.ts';
export type Intent={kind:string;[key:string]:unknown};
type Key=Pick<KeyboardEvent,'key'|'code'|'altKey'|'ctrlKey'|'metaKey'|'shiftKey'|'repeat'|'isComposing'> & {getModifierState?:(key:string)=>boolean};
type Mods=Pick<KeyboardEvent,'altKey'|'ctrlKey'|'metaKey'|'shiftKey'>;
// Wire mask: Alt=1, Control=2, Meta=4, Shift=8 (also used for pointer and wheel events).
export const modifierMask=(e:Mods)=>Number(e.altKey)+2*Number(e.ctrlKey)+4*Number(e.metaKey)+8*Number(e.shiftKey);
const mask=modifierMask;
// Physical keys whose character can travel as a real keystroke; anything else is delivered as text.
const printableCode=/^(?:Key[A-Z]|Digit[0-9]|Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal)|Space|Semicolon|Equal|Comma|Minus|Period|Slash|Backquote|BracketLeft|Backslash|BracketRight|Quote|IntlBackslash)$/;
export type LocalCommand='address'|'tab.new'|'tab.close'|'tab.reopen'|'tab.next'|'tab.prev'|'zoom.in'|'zoom.out'|'zoom.reset'|'copy'|'cut'|'paste'|'paste-plain'|'browser';
// Letter shortcuts follow the keyboard layout, as Chrome's do (AZERTY Ctrl+Z is undo, not Ctrl+W);
// other scripts, digits and punctuation keep the physical key.
export const shortcutCode=(key:string,code:string)=>/^[a-z]$/i.test(key)?'Key'+key.toUpperCase():code;
// Chrome's browser-level shortcuts, performed by the owner's UI while the remote page has focus.
// 'paste' keeps the native paste event, 'browser' leaves the key to the local browser (e.g. F11).
// Everything else reaches the remote page first; the worker answers with Chrome's action if the page did not consume it.
export function localShortcut(e:Key):LocalCommand|null{
  const ctrl=e.ctrlKey||e.metaKey,shift=e.shiftKey,alt=e.altKey,code=shortcutCode(e.key,e.code);
  if(ctrl&&!alt){
    // Ctrl and +, - or 0 wherever the layout puts them (e.g. + on a German keyboard).
    if(e.key==='+'||e.key==='=')return 'zoom.in';
    if(e.key==='-')return 'zoom.out';
    switch(code){
      case 'KeyL':return shift?null:'address';
      case 'KeyT':return shift?'tab.reopen':'tab.new';
      case 'KeyN':return shift?'browser':'tab.new';
      case 'KeyW':case 'F4':return shift?'browser':'tab.close';
      case 'Tab':return shift?'tab.prev':'tab.next';
      case 'Equal':case 'NumpadAdd':return 'zoom.in';
      case 'Minus':case 'NumpadSubtract':return 'zoom.out';
      case 'Digit0':case 'Numpad0':return 'zoom.reset';
      case 'KeyC':case 'Insert':return shift?null:'copy';
      case 'KeyX':return shift?null:'cut';
      case 'KeyV':return shift?'paste-plain':'paste';
    }
    return null;
  }
  if(alt&&!ctrl&&!shift&&code==='KeyD')return 'address';
  if(!ctrl&&!alt&&!shift&&code==='F6')return 'address';
  if(shift&&!ctrl&&!alt&&code==='Delete')return 'cut';
  if(shift&&!ctrl&&!alt&&code==='Insert')return 'paste';
  if(!ctrl&&!alt&&code==='F11')return 'browser';
  return null;
}
export type UiCommand='address'|'find'|'find-next'|'find-prev'|'reload'|'hard-reload'|'back'|'forward'|'print'|'tab.new'|'tab.close'|'tab.reopen'|'tab.next'|'tab.prev'|'zoom.in'|'zoom.out'|'zoom.reset';
// The same browser shortcuts while focus is in Jarvis' own controls (address bar, buttons): they act on the
// remote tab, never on the Jarvis page itself (F5 must not reload the app, Alt+Left must not leave it).
export function uiShortcut(e:Key):UiCommand|null{
  const ctrl=e.ctrlKey||e.metaKey,shift=e.shiftKey,alt=e.altKey,code=shortcutCode(e.key,e.code);
  if(alt&&!ctrl&&!shift){if(code==='ArrowLeft')return 'back';if(code==='ArrowRight')return 'forward';}
  if(code==='F5'&&!alt)return ctrl||shift?'hard-reload':'reload';
  if(code==='F3'&&!ctrl&&!alt)return shift?'find-prev':'find-next';
  if(ctrl&&!alt){
    switch(code){
      case 'KeyF':return shift?null:'find';
      case 'KeyG':return shift?'find-prev':'find-next';
      case 'KeyR':return shift?'hard-reload':'reload';
      case 'KeyP':return shift?null:'print';
    }
  }
  const local=localShortcut(e);
  return local&&!['copy','cut','paste','paste-plain','browser'].includes(local)?local as UiCommand:null;
}
export class InputBridge {
  private focused=false;
  private composing=false;
  private echo:{text:string;at:number}|null=null;
  private held=new Map<string,Key>();
  // The printable keystroke whose character the receiver is about to report.
  private pending:{key:string;code:string;shift:boolean;repeat:boolean}|null=null;
  private emit:(event:Intent)=>void;
  constructor(emit:(event:Intent)=>void){this.emit=emit}
  setFocused(focus:boolean){
    if(!focus){for(const e of this.held.values())this.dispatch({...e,altKey:false,ctrlKey:false,metaKey:false,shiftKey:false},'up');this.held.clear();this.composing=false;this.echo=null;this.pending=null}
    this.focused=focus;
  }
  startComposition(){if(this.focused){this.composing=true;this.echo=null;this.pending=null}}
  endComposition(text:string){if(!this.focused||!this.composing)return;this.composing=false;if(text&&withinTextLimit(text)){this.emit({kind:'text',text});this.echo={text,at:performance.now()}}}
  input(text:string,type:string){
    if(!this.focused||this.composing||type==='insertFromPaste'||type==='insertCompositionText'&&!this.echo)return;
    const echo=this.echo;this.echo=null;const key=this.pending;this.pending=null;
    if(echo&&text===echo.text&&performance.now()-echo.at<180)return;
    if(!text||!withinTextLimit(text))return;
    // Exactly the character of the key just pressed: send it as that keystroke, so the page gets keydown/keypress
    // like in Chrome. IME results, dead keys, AltGr and UniKey's injected letters differ and stay plain text.
    if(key&&type==='insertText'&&text===key.key&&printableCode.test(key.code)){
      this.held.set(key.code,{key:key.key,code:key.code,altKey:false,ctrlKey:false,metaKey:false,shiftKey:key.shift,repeat:false,isComposing:false});
      this.emit({kind:'key',action:'down',key:key.key,code:key.code,modifiers:key.shift?8:0,repeat:key.repeat,text});return;
    }
    this.emit({kind:'text',text});
  }
  paste(text:string,plain=false){if(this.focused&&text&&withinTextLimit(text)){this.emit({kind:'clipboard.paste',text,reqId:crypto.randomUUID(),...(plain?{plain:true}:{})})}}
  key(e:Key,action:'down'|'up'){
    if(!this.focused||this.composing||e.isComposing||['Process','Dead','Unidentified'].includes(e.key))return false;
    if(action==='down')this.echo=null;
    // Browser-level shortcuts are performed locally (see localShortcut) and never forwarded.
    if(localShortcut(e)){if(action==='up')this.held.delete(e.code);return false}
    const accel=e.ctrlKey||e.metaKey;
    const altGraph=e.getModifierState?.('AltGraph')||e.ctrlKey&&e.altKey&&!e.metaKey;
    if([...e.key].length===1&&(!accel&&!e.altKey||altGraph)){
      if(action==='down'){this.pending=altGraph||e.altKey?null:{key:e.key,code:e.code,shift:e.shiftKey,repeat:e.repeat};return false}
      if(this.pending?.code===e.code)this.pending=null;
      const held=this.held.get(e.code);if(!held)return false;
      this.held.delete(e.code);this.dispatch({...held,repeat:false},'up');return true;
    }
    // Native modifier press alone must not steal a local Ctrl+V or leave it held remotely.
    // The input adapter uses the modifier mask on each substantive key.
    if(['Control','Meta','OS','Alt','AltGraph','Shift','CapsLock'].includes(e.key))return false;
    if(action==='up'&&!this.held.delete(e.code))return false;
    if(action==='down')this.held.set(e.code,{key:e.key,code:e.code,altKey:e.altKey,ctrlKey:e.ctrlKey,metaKey:e.metaKey,shiftKey:e.shiftKey,isComposing:false,repeat:false});
    this.dispatch(e,action);return true;
  }
  private dispatch(e:Key,action:'down'|'up'){this.emit({kind:'key',action,key:e.key,code:e.code,modifiers:mask(e),repeat:e.repeat})}
}
