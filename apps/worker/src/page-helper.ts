import type {CDPSession} from 'playwright';

// A private isolated world in each tab's frames (those rendered by the tab's own process). Page scripts cannot
// reach its globals or listeners. It only describes what is under a right click, tells whether the page consumed
// a shortcut or a Ctrl+wheel, finds text like Chrome's find bar, and reports cursor shape, hovered link and zoom.
export const HELPER_WORLD='jarvis-browser-ui';
export const HELPER_BINDING='__jarvisBrowserUi';
const CURSOR_LIST=['default','pointer','text','vertical-text','wait','progress','crosshair','move','not-allowed','no-drop','grab','grabbing','help','cell','copy','alias','context-menu','all-scroll','col-resize','row-resize','n-resize','e-resize','s-resize','w-resize','ne-resize','nw-resize','se-resize','sw-resize','ew-resize','ns-resize','nesw-resize','nwse-resize','zoom-in','zoom-out','none'];
export const CURSORS=new Set(CURSOR_LIST);

// Plain JavaScript in a string: transpiler helpers must never leak into the page. No template literals inside.
export const HELPER_SOURCE=String.raw`(() => {
'use strict';
const G = globalThis;
if (G.__jbUi) return;
const U = G.__jbUi = {};
const emit = (k, v) => { try { const b = G.__jarvisBrowserUi; if (typeof b === 'function') b(JSON.stringify({ k: k, v: v })); } catch (e) {} };
const cut = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');
const oneLine = (s, n) => cut(String(s || '').replace(/\s+/g, ' ').trim(), n);
const webUrl = (u) => { try { const x = new URL(String(u), document.baseURI); return (x.protocol === 'https:' || x.protocol === 'http:') ? x.href.slice(0, 2048) : ''; } catch (e) { return ''; } };
const hrefOf = (a) => (typeof a.href === 'string' ? a.href : (a.href && a.href.baseVal) || a.getAttribute('href') || '');
const elementOf = (n) => (n && n.nodeType === 1 ? n : (n && n.parentElement) || null);
const up = (el) => el.parentElement || (el.parentNode && el.parentNode.nodeType === 11 ? el.parentNode.host : null) || null;
const closest = (el, sel) => { for (let e = el; e; e = up(e)) { if (e.matches && e.matches(sel)) return e; } return null; };
const FIELD_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number']);
const isField = (el) => !!el && (el.localName === 'textarea' || (el.localName === 'input' && FIELD_TYPES.has(el.type)));
// composedPath() is empty once dispatch ends, so targets are taken while the event is live.
const targetOf = (e) => { const p = e.composedPath ? e.composedPath() : []; return elementOf(p.length ? p[0] : e.target); };
const enabled = (cmd) => { try { return document.queryCommandEnabled(cmd); } catch (e) { return true; } };

// Right click. The deciding listener is (re)appended while the event is being dispatched, so it runs after every
// contextmenu listener the page has on window (window.oncontextmenu included) and sees the page's choice.
let menu = null;
addEventListener('contextmenu', (e) => {
  menu = { e: e, t: targetOf(e), at: Date.now(), done: false, page: false, info: null };
  removeEventListener('contextmenu', decide);
  addEventListener('contextmenu', decide, { once: true });
}, true);
function decide(e) {
  if (!menu || menu.e !== e || menu.done) return;
  const page = e.defaultPrevented;
  // Chromium's native menu would open on the private display where nobody can see or close it.
  if (!page) e.preventDefault();
  menu.done = true; menu.page = page; menu.info = page ? null : describe(e, menu.t);
}
function describe(e, t) {
  const info = { x: e.clientX, y: e.clientY };
  if (!t) return info;
  const a = closest(t, 'a[href],area[href]');
  if (a) { const url = webUrl(hrefOf(a)); if (url) info.link = { url: url, text: oneLine(a.innerText || a.textContent, 300) }; }
  const m = closest(t, 'img,video,audio');
  if (m) {
    const src = webUrl(m.currentSrc || m.src || '');
    if (m.localName === 'img') info.image = { url: src };
    else info.media = { type: m.localName, url: src };
  }
  const sel = getSelection();
  if (isField(t)) {
    const s = t.selectionStart, f = t.selectionEnd, has = s !== null && f !== null && s !== f;
    const secret = t.type === 'password', ro = t.readOnly || t.disabled;
    info.editable = { cut: has && !ro && !secret, copy: has && !secret, paste: !ro, selectAll: true, undo: !ro && enabled('undo'), redo: !ro && enabled('redo') };
    if (has && !secret) info.selection = oneLine(t.value.slice(s, f), 512);
    return info;
  }
  if (t.isContentEditable) {
    const r = sel && sel.rangeCount ? sel.getRangeAt(0) : null, has = !!r && !r.collapsed;
    info.editable = { cut: has, copy: has, paste: true, selectAll: true, undo: enabled('undo'), redo: enabled('redo') };
  }
  if (sel && !sel.isCollapsed) { const s = oneLine(sel.toString(), 512); if (s) info.selection = s; }
  return info;
}
U.takeMenu = (since) => {
  const m = menu; menu = null;
  if (!m || m.at < since) return { seen: false };
  if (m.done) return m.page ? { seen: true, page: true } : { seen: true, page: false, info: m.info };
  // A page handler stopped propagation before our listener: Chromium's native menu opens unless the page cancelled it.
  return m.e.defaultPrevented ? { seen: true, page: true } : { seen: true, page: false, native: true, info: describe(m.e, m.t) };
};

// Did the page consume the key or wheel event sent at "since" (worker clock, same host)?
// 1 = yes, 0 = no, -1 = this frame did not receive it.
let lastKey = null, lastKeyAt = 0, lastWheel = null, lastWheelAt = 0;
addEventListener('keydown', (e) => { lastKey = e; lastKeyAt = Date.now(); }, true);
addEventListener('wheel', (e) => { lastWheel = e; lastWheelAt = Date.now(); }, { capture: true, passive: true });
U.keyTaken = (code, since) => (lastKey && lastKeyAt >= since && lastKey.code === code ? (lastKey.defaultPrevented ? 1 : 0) : -1);
U.wheelTaken = (since) => (lastWheel && lastWheelAt >= since ? (lastWheel.defaultPrevented ? 1 : 0) : -1);

// Cursor shape and hovered link, pushed only when they change.
const CURSORS = new Set(${JSON.stringify(CURSOR_LIST)});
const textAt = (x, y) => {
  const p = document.caretPositionFromPoint ? document.caretPositionFromPoint(x, y) : null;
  const n = p && p.offsetNode;
  if (!n || n.nodeType !== 3 || !/\S/.test(n.data)) return false;
  const r = document.createRange(); r.selectNodeContents(n);
  const rects = r.getClientRects();
  for (let i = 0; i < rects.length; i++) { const q = rects[i]; if (x >= q.left && x <= q.right && y >= q.top && y <= q.bottom) return true; }
  return false;
};
const cursorAt = (t, x, y) => {
  const cs = getComputedStyle(t);
  let c = cs.cursor || 'auto';
  const comma = c.lastIndexOf(',');
  if (comma >= 0) c = c.slice(comma + 1).trim();
  if (c !== 'auto') return CURSORS.has(c) ? c : 'default';
  if (isField(t) || t.isContentEditable) return 'text';
  if ((cs.userSelect || cs.webkitUserSelect) === 'none') return 'default';
  return textAt(x, y) ? 'text' : 'default';
};
let cursor = 'default', hover = '', moved = null, moveTimer = 0;
const track = () => {
  moveTimer = 0; const m = moved; moved = null; if (!m) return;
  let c = 'default', h = '';
  try { const t = m.t; if (t && t.isConnected) { c = cursorAt(t, m.x, m.y); const a = closest(t, 'a[href],area[href]'); if (a) h = webUrl(hrefOf(a)); } } catch (x) {}
  if (c !== cursor) { cursor = c; emit('cursor', c); }
  if (h !== hover) { hover = h; emit('hover', h); }
};
addEventListener('mousemove', (e) => { moved = { t: targetOf(e), x: e.clientX, y: e.clientY }; if (!moveTimer) moveTimer = setTimeout(track, 40); }, { capture: true, passive: true });
addEventListener('mousedown', () => { if (hover) { hover = ''; emit('hover', ''); } }, { capture: true, passive: true });
// Another frame reports while the pointer is over it: coming back, this document reports afresh.
addEventListener('mouseout', (e) => { if (!e.relatedTarget) { cursor = null; hover = null; } }, { capture: true, passive: true });
// Browser zoom changes devicePixelRatio and fires resize. Only the top document's ratio is the tab zoom:
// in a subframe it also includes any CSS zoom its embedder applies.
let dpr = 0;
const zoom = () => { if (devicePixelRatio !== dpr) { dpr = devicePixelRatio; emit('zoom', dpr); } };
if (window.top === window) { addEventListener('resize', zoom); zoom(); }

// Find in page: case and diacritic insensitive like Chrome, across inline elements, open shadow roots included.
const SKIP = new Set(['script', 'style', 'noscript', 'template', 'textarea', 'input', 'select', 'option', 'iframe', 'object', 'embed', 'head', 'canvas', 'video', 'audio', 'img', 'svg']);
const folded = new Map();
const fold = (ch) => {
  const c = ch.charCodeAt(0);
  if (ch.length === 1 && c < 128) return c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : ch;
  let f = folded.get(ch);
  if (f === undefined) { f = ch.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\u0111/g, 'd'); if (folded.size < 8192) folded.set(ch, f); }
  return f;
};
const isSpace = (c) => c <= 32 || c === 160 || c === 0x2028 || c === 0x2029;
const foldQuery = (q) => {
  let s = '', space = true;
  for (const ch of String(q)) { if (isSpace(ch.charCodeAt(0))) { if (!space) { s += ' '; space = true; } continue; } space = false; s += fold(ch); }
  return s.trim();
};
function corpus() {
  const segs = [], parts = [];
  let pos = 0, space = true, lastBlock = null;
  const vis = new Map(), blocks = new Map();
  const visible = (el) => { let v = vis.get(el); if (v === undefined) { v = el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : true; vis.set(el, v); } return v; };
  const blockOf = (el) => {
    let b = blocks.get(el); if (b !== undefined) return b;
    let e = el;
    while (e) { const d = getComputedStyle(e).display; if (!(d.startsWith('inline') || d === 'contents' || d.startsWith('ruby'))) break; e = up(e); }
    b = e || document.documentElement; blocks.set(el, b); return b;
  };
  const brk = () => { if (pos && !space) { parts.push('\n'); pos++; } space = true; };
  const stack = [document.documentElement];
  while (stack.length) {
    const n = stack.pop();
    if (!n) continue;
    if (n.nodeType === 3) {
      const p = n.parentElement || (n.parentNode && n.parentNode.host);
      const data = n.data;
      if (!p || !data || !visible(p)) continue;
      const b = blockOf(p);
      if (b !== lastBlock) { brk(); lastBlock = b; }
      const map = []; let s = '';
      for (let i = 0; i < data.length;) {
        const cp = data.codePointAt(i), len = cp > 0xffff ? 2 : 1;
        if (isSpace(cp)) { if (!space) { s += ' '; map.push(i); space = true; } i += len; continue; }
        space = false;
        const f = fold(data.slice(i, i + len));
        for (let j = 0; j < f.length; j++) map.push(i);
        s += f; i += len;
      }
      if (s) { segs.push({ node: n, start: pos, map: map }); parts.push(s); pos += s.length; }
      continue;
    }
    if (n.nodeType !== 1 && n.nodeType !== 11) continue;
    if (n.nodeType === 1) {
      const tag = n.localName;
      if (SKIP.has(tag)) continue;
      if (tag === 'br') { brk(); continue; }
    }
    let kids;
    if (n.shadowRoot) kids = n.shadowRoot.childNodes;
    else if (n.localName === 'slot') { const a = n.assignedNodes(); kids = a.length ? a : n.childNodes; }
    else kids = n.childNodes;
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return { text: parts.join(''), segs: segs };
}
const segAt = (c, p) => {
  let lo = 0, hi = c.segs.length - 1;
  while (lo <= hi) { const mid = (lo + hi) >> 1, s = c.segs[mid]; if (p < s.start) hi = mid - 1; else if (p >= s.start + s.map.length) lo = mid + 1; else return s; }
  return null;
};
const toRange = (c, a, b) => {
  const s = segAt(c, a), e = segAt(c, b - 1);
  if (!s || !e) return null;
  const so = s.map[a - s.start], eo = e.map[b - 1 - e.start];
  const cp = e.node.data.codePointAt(eo);
  const r = document.createRange();
  try { r.setStart(s.node, so); r.setEnd(e.node, eo + (cp > 0xffff ? 2 : 1)); } catch (x) { return null; }
  return r;
};
const search = (q) => {
  const c = corpus(), out = [];
  let from = 0;
  while (out.length < 1000) { const at = c.text.indexOf(q, from); if (at < 0) break; const r = toRange(c, at, at + q.length); if (r) out.push(r); from = at + q.length; }
  return out;
};
const before = (a, b) => { try { return a.compareBoundaryPoints(Range.START_TO_START, b) < 0; } catch (x) { return false; } };
const same = (a, b) => { try { return a.compareBoundaryPoints(Range.START_TO_START, b) === 0; } catch (x) { return false; } };
let F = null;
const SHEET = '::highlight(jarvis-find){background-color:#ffff00;color:#000}::highlight(jarvis-find-active){background-color:#ff9632;color:#000}';
const adopt = (root) => { try { if (!root.adoptedStyleSheets.includes(F.sheet)) root.adoptedStyleSheets = root.adoptedStyleSheets.concat([F.sheet]); F.roots.add(root); } catch (x) {} };
const paint = () => {
  if (!G.Highlight || !G.CSS || !CSS.highlights) return;
  if (!F.ranges.length) { CSS.highlights.delete('jarvis-find'); CSS.highlights.delete('jarvis-find-active'); return; }
  CSS.highlights.set('jarvis-find', new Highlight(...F.ranges));
  const active = new Highlight(F.ranges[F.idx]); active.priority = 1;
  CSS.highlights.set('jarvis-find-active', active);
  adopt(document);
  for (const r of F.ranges) { const root = r.startContainer.getRootNode(); if (root !== document && root.adoptedStyleSheets) adopt(root); }
};
const reveal = (range) => {
  let r = range.getBoundingClientRect();
  for (let el = elementOf(range.startContainer); el && el !== document.documentElement && el !== document.body; el = up(el)) {
    const s = getComputedStyle(el);
    const y = /(auto|scroll|overlay)/.test(s.overflowY) && el.scrollHeight > el.clientHeight;
    const x = /(auto|scroll|overlay)/.test(s.overflowX) && el.scrollWidth > el.clientWidth;
    if (!x && !y) continue;
    const b = el.getBoundingClientRect();
    if (y && (r.top < b.top || r.bottom > b.bottom)) el.scrollTop += (r.top + r.bottom) / 2 - (b.top + b.bottom) / 2;
    if (x && (r.left < b.left || r.right > b.right)) el.scrollLeft += (r.left + r.right) / 2 - (b.left + b.right) / 2;
    r = range.getBoundingClientRect();
  }
  if (r.top < 0 || r.bottom > innerHeight) scrollBy(0, (r.top + r.bottom) / 2 - innerHeight / 2);
  if (r.left < 0 || r.right > innerWidth) scrollBy((r.left + r.right) / 2 - innerWidth / 2, 0);
};
U.find = (query, forward, again) => {
  const q = foldQuery(query);
  if (!q) { U.findStop(false); return { matches: 0, active: 0 }; }
  if (!F) {
    const sheet = new CSSStyleSheet(); sheet.replaceSync(SHEET);
    F = { q: '', ranges: [], idx: 0, sheet: sheet, roots: new Set(), dirty: true, mo: null };
    F.mo = new MutationObserver(() => { if (F) F.dirty = true; });
    F.mo.observe(document, { subtree: true, childList: true, characterData: true });
  }
  const prev = F.ranges[F.idx] || null;
  if (F.q !== q || F.dirty) {
    const ranges = search(q);
    let idx = -1;
    if (prev && F.q === q && again) idx = forward ? ranges.findIndex((r) => before(prev, r)) : ranges.findLastIndex((r) => before(r, prev));
    else if (prev) idx = ranges.findIndex((r) => before(prev, r) || same(prev, r));
    else idx = ranges.findIndex((r) => r.getBoundingClientRect().bottom >= 0);
    if (idx < 0) idx = again && !forward ? ranges.length - 1 : 0;
    F.q = q; F.dirty = false; F.ranges = ranges; F.idx = Math.max(0, idx);
  } else if (again && F.ranges.length) {
    F.idx = (F.idx + (forward ? 1 : -1) + F.ranges.length) % F.ranges.length;
  }
  F.dirty = false;
  paint();
  if (F.ranges.length) reveal(F.ranges[F.idx]);
  return { matches: F.ranges.length, active: F.ranges.length ? F.idx + 1 : 0 };
};
U.findStop = (select) => {
  if (!F) return true;
  const r = F.ranges[F.idx];
  if (select && r && !r.collapsed) { try { const s = getSelection(); s.removeAllRanges(); s.addRange(r); } catch (x) {} }
  try { CSS.highlights.delete('jarvis-find'); CSS.highlights.delete('jarvis-find-active'); } catch (x) {}
  for (const root of F.roots) { try { root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== F.sheet); } catch (x) {} }
  F.mo.disconnect(); F = null;
  return true;
};
})();`;

export type HelperEvent={kind:'cursor';value:string}|{kind:'hover';value:string}|{kind:'zoom';value:number};
export interface MenuInfo{x:number;y:number;link?:{url:string;text:string};image?:{url:string};media?:{type:string;url:string};
 selection?:string;editable?:{cut:boolean;copy:boolean;paste:boolean;selectAll:boolean;undo:boolean;redo:boolean}}
const webUrl=(v:unknown)=>typeof v==='string'&&v.length<=2048&&/^https?:\/\//i.test(v)?v:'';
const flag=(v:unknown)=>v===true;
const text=(v:unknown,n:number)=>typeof v==='string'?v.slice(0,n):'';
// Values coming back from the page world are untrusted: rebuild them with fixed shapes and bounds.
export function cleanMenu(v:unknown):MenuInfo|null{
 if(!v||typeof v!=='object')return null;const m=v as Record<string,any>;
 const num=(x:unknown)=>typeof x==='number'&&Number.isFinite(x)?x:0;
 const out:MenuInfo={x:num(m.x),y:num(m.y)};
 if(m.link&&typeof m.link==='object'&&webUrl(m.link.url))out.link={url:m.link.url,text:text(m.link.text,300)};
 if(m.image&&typeof m.image==='object')out.image={url:webUrl(m.image.url)};
 if(m.media&&typeof m.media==='object'&&['video','audio'].includes(m.media.type))out.media={type:m.media.type,url:webUrl(m.media.url)};
 const sel=text(m.selection,512);if(sel)out.selection=sel;
 if(m.editable&&typeof m.editable==='object'){const e=m.editable;out.editable={cut:flag(e.cut),copy:flag(e.copy),paste:flag(e.paste),selectAll:flag(e.selectAll),undo:flag(e.undo),redo:flag(e.redo)};}
 return out;
}

type Send=(method:string,params?:Record<string,unknown>)=>Promise<any>;
export type HelperMethod='takeMenu'|'keyTaken'|'wheelTaken'|'find'|'findStop';
type HelperArg=string|number|boolean;
const MAX_FRAMES=16;
// One per renderer target: the tab itself, or a cross-site iframe that Chromium renders in another process.
export class PageHelper{
 private frameId='';private installed=false;
 constructor(private cdp:CDPSession,private onEvent:(e:HelperEvent)=>void){}
 async install(){
  const send=this.cdp.send.bind(this.cdp) as unknown as Send;
  this.cdp.on('Runtime.bindingCalled' as any,(e:{name?:string;payload?:string})=>{
   if(e.name!==HELPER_BINDING||typeof e.payload!=='string'||e.payload.length>4096)return;
   let m:any;try{m=JSON.parse(e.payload);}catch{return;}
   if(m?.k==='cursor'&&typeof m.v==='string'&&CURSORS.has(m.v))this.onEvent({kind:'cursor',value:m.v});
   else if(m?.k==='hover'&&typeof m.v==='string')this.onEvent({kind:'hover',value:webUrl(m.v)});
   else if(m?.k==='zoom'&&typeof m.v==='number'&&Number.isFinite(m.v)&&m.v>=0.2&&m.v<=6)this.onEvent({kind:'zoom',value:m.v});
  });
  // Runtime must be enabled for binding notifications; the binding exists only in the helper world.
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Runtime.addBinding',{name:HELPER_BINDING,executionContextName:HELPER_WORLD});
  await send('Page.addScriptToEvaluateOnNewDocument',{source:HELPER_SOURCE,worldName:HELPER_WORLD,runImmediately:true});
  const tree=await send('Page.getFrameTree');this.frameId=tree?.frameTree?.frame?.id??'';this.installed=!!this.frameId;
 }
 setFrame(id:string){if(id)this.frameId=id;}
 dispose(){this.installed=false;void this.cdp.detach().catch(()=>{});}
 // Fixed expressions only: callers pass a method name and JSON-encoded arguments, never page-provided code.
 call<T>(method:HelperMethod,...args:HelperArg[]):Promise<T|undefined>{
  return this.installed?this.evalIn<T>(this.frameId,method,args):Promise.resolve(undefined);
 }
 // Same-process subframes run the helper too (frames rendered by another process have their own PageHelper).
 // One promise per frame, so a caller can settle on the first decisive answer without waiting for slow frames.
 async childCalls<T>(method:HelperMethod,...args:HelperArg[]):Promise<Promise<T|undefined>[]>{
  if(!this.installed)return [];
  let tree:any;try{tree=await (this.cdp.send.bind(this.cdp) as unknown as Send)('Page.getFrameTree');}catch{return [];}
  const ids:string[]=[];
  const walk=(n:any)=>{for(const c of Array.isArray(n?.childFrames)?n.childFrames:[]){if(ids.length>=MAX_FRAMES)return;if(typeof c?.frame?.id==='string')ids.push(c.frame.id);walk(c);}};
  walk(tree?.frameTree);
  return ids.map(id=>this.evalIn<T>(id,method,args));
 }
 private async evalIn<T>(frameId:string,method:HelperMethod,args:HelperArg[]):Promise<T|undefined>{
  const send=this.cdp.send.bind(this.cdp) as unknown as Send;
  // Mid-navigation the world may be gone; callers treat "no answer" as "page did not handle it".
  try{
   const world=await send('Page.createIsolatedWorld',{frameId,worldName:HELPER_WORLD});
   const r=await send('Runtime.evaluate',{expression:'globalThis.__jbUi&&globalThis.__jbUi.'+method+'('+args.map(a=>JSON.stringify(a)).join(',')+')',contextId:world.executionContextId,returnByValue:true});
   return r?.exceptionDetails?undefined:r?.result?.value as T;
  }catch{return undefined;}
 }
}
