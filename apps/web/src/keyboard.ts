import { withinTextLimit } from './clipboard.ts';
export type Intent={kind:string;[key:string]:unknown};
type Key=Pick<KeyboardEvent,'key'|'code'|'altKey'|'ctrlKey'|'metaKey'|'shiftKey'|'repeat'|'isComposing'> & {getModifierState?:(key:string)=>boolean};
const mask=(e:Key)=>Number(e.altKey)+2*Number(e.ctrlKey)+4*Number(e.metaKey)+8*Number(e.shiftKey);
export class InputBridge {
  private focused=false;
  private composing=false;
  private echo:{text:string;at:number}|null=null;
  private held=new Map<string,Key>();
  private emit:(event:Intent)=>void;
  constructor(emit:(event:Intent)=>void){this.emit=emit}
  setFocused(focus:boolean){
    if(!focus){for(const e of this.held.values())this.dispatch({...e,altKey:false,ctrlKey:false,metaKey:false,shiftKey:false},'up');this.held.clear();this.composing=false;this.echo=null}
    this.focused=focus;
  }
  startComposition(){if(this.focused){this.composing=true;this.echo=null}}
  endComposition(text:string){if(!this.focused||!this.composing)return;this.composing=false;if(text&&withinTextLimit(text)){this.emit({kind:'text',text});this.echo={text,at:performance.now()}}}
  input(text:string,type:string){
    if(!this.focused||this.composing||type==='insertFromPaste'||type==='insertCompositionText'&&!this.echo)return;
    const echo=this.echo;this.echo=null;
    if(echo&&text===echo.text&&performance.now()-echo.at<180)return;
    if(text&&withinTextLimit(text))this.emit({kind:'text',text});
  }
  paste(text:string){if(this.focused&&text&&withinTextLimit(text)){this.emit({kind:'clipboard.paste',text,reqId:crypto.randomUUID()})}}
  key(e:Key,action:'down'|'up'){
    if(!this.focused||this.composing||e.isComposing||['Process','Dead','Unidentified'].includes(e.key))return false;
    if(action==='down')this.echo=null;
    const key=e.key.toLowerCase(), accel=e.ctrlKey||e.metaKey;
    if(accel&&['c','v','x','l','t','w','r','n'].includes(key))return key==='x';
    const altGraph=e.getModifierState?.('AltGraph')||e.ctrlKey&&e.altKey&&!e.metaKey;
    if(e.key.length===1&&(!accel&&!e.altKey||altGraph))return false;
    // Native modifier press alone must not steal a local Ctrl+V or leave it held remotely.
    // The input adapter uses the modifier mask on each substantive key.
    if(['Control','Meta','OS','Alt','AltGraph','Shift','CapsLock'].includes(e.key))return false;
    if(action==='up'&&!this.held.delete(e.code))return false;
    if(action==='down')this.held.set(e.code,{key:e.key,code:e.code,altKey:e.altKey,ctrlKey:e.ctrlKey,metaKey:e.metaKey,shiftKey:e.shiftKey,isComposing:false,repeat:false});
    this.dispatch(e,action);return true;
  }
  private dispatch(e:Key,action:'down'|'up'){this.emit({kind:'key',action,key:e.key,code:e.code,modifiers:mask(e),repeat:e.repeat})}
}
