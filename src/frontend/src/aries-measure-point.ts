/** Locate a verified pad in the active BoardRipper board. Local UI only. */
import type { BoardData, Part, Pin } from './parsers/types';
import { boardStore } from './store/board-store';
import { boardPanelId, ensureBoardPanel, getDockviewApi } from './store/dockview-api';

type MatchPin = Pick<Pin, 'number' | 'name' | 'net' | 'side' | 'position'>;
type MatchPart = Pick<Part, 'name' | 'hidden'> & { pins: readonly MatchPin[] };
type MatchResult =
  | { kind: 'ok'; partIndex: number; pinIndex: number; component: string; label: string; pin: MatchPin }
  | { kind: 'missing' | 'ambiguous' | 'wrong-net' | 'hidden' | 'invalid'; };

export function resolveMeasurePoint(
  parts: readonly MatchPart[], component: string, label: string, expectedNet = '',
): MatchResult {
  component = component.trim();
  label = label.trim();
  expectedNet = expectedNet.trim();
  if (!component || !label) return { kind: 'invalid' };

  // Never do substring matching or convert alphanumeric/zero-padded pin labels.
  const matches = parts.flatMap((part, partIndex) =>
    part.name.trim().toUpperCase() === component.toUpperCase() ? [{ part, partIndex }] : [],
  );
  if (!matches.length) return { kind: 'missing' };
  if (matches.length > 1) return { kind: 'ambiguous' };
  const { part, partIndex } = matches[0];
  if (part.hidden) return { kind: 'hidden' };
  const pins = part.pins.flatMap((pin, pinIndex) => {
    const candidate = pin.number.trim() || pin.name.trim();
    return candidate === label ? [{ pin, pinIndex, candidate }] : [];
  });
  if (!pins.length) return { kind: 'missing' };
  if (pins.length > 1) return { kind: 'ambiguous' };
  const { pin, pinIndex, candidate } = pins[0];
  if (expectedNet && pin.net.trim() !== expectedNet) return { kind: 'wrong-net' };
  if ((pin.side !== 'top' && pin.side !== 'bottom') ||
      !Number.isFinite(pin.position.x) || !Number.isFinite(pin.position.y)) {
    return { kind: 'invalid' };
  }
  return { kind: 'ok', partIndex, pinIndex, component: part.name, label: candidate, pin };
}

type SearchKind = 'part' | 'net';
export type MeasureSearchHit = {
  kind: SearchKind; name: string; key: string; detail: string; partIndex?: number;
};
type SearchBoard = Pick<BoardData, 'parts' | 'nets' | 'primarySide'>;
const EMPTY = 'Mở đúng bo trước khi tìm điểm đo.';
const MAX_SUGGESTIONS = 14;
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function physicalSide(board: SearchBoard, side: 'top' | 'bottom' | 'both') {
  if (side === 'both') return 'Hai mặt';
  return (side === 'top') === (board.primarySide !== 'bottom') ? 'TOP' : 'BOTTOM';
}

export function indexMeasureSearch(board: SearchBoard): MeasureSearchHit[] {
  const entries: MeasureSearchHit[] = [];
  const labels = new Map<string, number>();
  for (const part of board.parts) {
    if (part.hidden || !part.name.trim()) continue;
    const key = part.name.trim().toUpperCase();
    labels.set(key, (labels.get(key) ?? 0) + 1);
  }
  board.parts.forEach((part, partIndex) => {
    if (part.hidden || !part.name.trim()) return;
    const key = part.name.trim().toUpperCase();
    const side = physicalSide(board, part.side);
    let detail = side + ' · ' + part.pins.length + ' chân';
    if ((labels.get(key) ?? 0) > 1) {
      if (part.boardIndex != null) detail += ` · Vùng ${part.boardIndex + 1}`;
      else if (Number.isFinite(part.origin?.x) && Number.isFinite(part.origin?.y))
        detail += ` · X ${Math.round(part.origin.x)}, Y ${Math.round(part.origin.y)}`;
      else detail += ' · Mã trùng';
    }
    entries.push({kind:'part', name:part.name, key, detail, partIndex});
  });
  for (const [name, net] of board.nets) {
    if (!name.trim()) continue;
    const count = net.pinIndices.reduce((sum,{partIndex,pinIndex})=>{
      const part=board.parts[partIndex], pin=part?.pins[pinIndex];
      return sum + Number(!!pin && !part.hidden && pin.net===name);
    },0);
    if (count) entries.push({kind:'net',name,key:name.trim().toUpperCase(),detail:count+' chân'});
  }
  return entries;
}

export function suggestMeasureSearch(index: readonly MeasureSearchHit[], raw: string): MeasureSearchHit[] {
  const q=raw.trim().toUpperCase();
  if(!q)return [];
  const results=index.flatMap((hit)=>{
    const at=hit.key.indexOf(q);
    return at<0?[]:[{hit, rank:hit.key===q?0:at===0?1:2,at}];
  }).sort((a,b)=>a.rank-b.rank || a.at-b.at || natural.compare(a.hit.name,b.hit.name) ||
    (a.hit.kind===b.hit.kind?0:a.hit.kind==='part'?-1:1));
  const displayed=results.slice(0,MAX_SUGGESTIONS);
  // A long prefix family must not conceal the other matching type.
  for(const kind of ['part','net'] as const){
    if(!displayed.some(x=>x.hit.kind===kind)){
      const pick=results.find(x=>x.hit.kind===kind);
      if(pick && displayed.length)displayed[displayed.length-1]=pick;
    }
  }
  return displayed.map(x=>x.hit);
}

export function installAriesMeasurePoint(): void {
  if (document.getElementById('aries-measure-point')) return;
  const holder = document.createElement('div');
  holder.id = 'aries-measure-point';
  holder.style.cssText = 'position:fixed;right:12px;bottom:54px;z-index:2147482999;font:14px system-ui,sans-serif;color:white';
  const shadow = holder.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
    :host{box-sizing:border-box} *{box-sizing:border-box}
    button,input{font:inherit;border:1px solid #6182a6;border-radius:8px;padding:8px;}
    button{color:white;background:#103960;cursor:pointer;min-height:42px;}
    button:disabled{opacity:.55;cursor:default;}
    button:focus-visible,input:focus-visible{outline:2px solid #6cdaff;outline-offset:2px}
    #open{display:block;margin-left:auto;}
    #open[hidden],form[hidden],ul[hidden]{display:none;}
    form{background:#09192d;border:1px solid #52779b;border-radius:10px;padding:11px;
         width:min(358px,calc(100vw - 28px));max-height:min(69vh,max(138px,calc(var(--measure-vh,100vh) - 70px)));overflow:auto;box-shadow:0 6px 28px #0008}
    .row{display:flex;align-items:center;gap:6px;}
    .heading{display:flex;align-items:center;justify-content:space-between;gap:8px;}
    label{display:block;margin:7px 0 5px;font-weight:600}
    #query{color:#f4f9ff;background:#0c253d;min-width:0;flex:1;font-size:16px;min-height:42px;}
    p{margin:7px 0;overflow-wrap:anywhere;}
    #board,#status{font-size:12px;color:#a9c9e2;}
    ul{list-style:none;padding:0;margin:7px 0 0;max-height:min(40vh,320px,max(72px,calc(var(--measure-vh,100vh) - 178px)));overflow:auto;overscroll-behavior:contain}
    li{display:flex;align-items:center;gap:7px;min-height:48px;padding:6px 8px;margin:3px 0;
       background:#102d48;border:1px solid #305372;border-radius:8px;cursor:pointer;}
    li:hover,li[aria-selected=true]{border-color:#76d3ef;background:#184664;}
    .entry{flex:1;min-width:0;overflow-wrap:anywhere;}
    .detail{display:block;color:#adc5d8;font-size:12px;margin-top:2px;}
    .kind{font-size:11px;white-space:nowrap;border-radius:20px;padding:3px 6px;color:#d7f4fd;background:#164257;}
    .kind.part{background:#39305d;color:#f3e6ff;}
  `;
  const open = document.createElement('button');
  open.textContent = 'Tìm điểm đo';
  open.id = 'open';
  open.type = 'button';
  open.setAttribute('aria-expanded', 'false');
  open.setAttribute('aria-controls', 'point-form');
  const form = document.createElement('form');
  form.id = 'point-form';
  form.hidden = true;
  form.setAttribute('aria-label', 'Tìm linh kiện hoặc net');
  const header=document.createElement('div');header.className='heading';
  const title=document.createElement('strong');title.textContent='Tìm điểm đo';
  const close=document.createElement('button');close.type='button';close.textContent='Đóng';
  header.append(title,close);
  const boardName = document.createElement('p');boardName.id='board';
  const labelField = document.createElement('label');labelField.htmlFor='query';labelField.textContent='Tên linh kiện hoặc tên net';
  const row=document.createElement('div');row.className='row';
  const input=document.createElement('input');
  input.id='query';input.type='text';input.maxLength=100;input.placeholder='VD: NR15 hoặc SYS_PWR';
  input.autocomplete='off';input.spellcheck=false;input.enterKeyHint='search';
  input.setAttribute('autocapitalize','off');
  input.setAttribute('role','combobox');
  input.setAttribute('aria-autocomplete','list');
  input.setAttribute('aria-controls','measure-suggestions');
  input.setAttribute('aria-describedby','status');
  input.setAttribute('aria-expanded','false');
  const clear=document.createElement('button');clear.type='button';clear.textContent='×';clear.setAttribute('aria-label','Xóa từ khóa');
  row.append(input,clear);
  const list=document.createElement('ul');list.id='measure-suggestions';list.hidden=true;
  list.setAttribute('role','listbox');list.setAttribute('aria-label','Gợi ý linh kiện và net');
  const status=document.createElement('p');status.id='status';status.setAttribute('role','status');
  form.append(header,boardName,labelField,row,list,status);
  shadow.append(style,open,form);document.body.append(holder);

  let scope = boardStore.activeTabId;
  let scopedBoard = boardStore.rawBoard;
  let indexedBoard: BoardData | null = null, index: MeasureSearchHit[] = [];
  let hits: MeasureSearchHit[] = [], selected=-1;

  function setSelection(i:number, scroll=false) {
    selected=i;
    [...list.children].forEach((item,j)=>item.setAttribute('aria-selected',String(j===i)));
    if(i>=0) {
      input.setAttribute('aria-activedescendant',`measure-option-${i}`);
      if(scroll)list.children[i]?.scrollIntoView({block:'nearest'});
    } else input.removeAttribute('aria-activedescendant');
  }
  function clearSuggestions() {
    hits=[];list.replaceChildren();list.hidden=true;setSelection(-1);
    input.setAttribute('aria-expanded','false');
  }
  function renderSuggestions() {
    clearSuggestions();
    const board=boardStore.board;
    if(!board){status.textContent=EMPTY;return;}
    if(indexedBoard!==board) {indexedBoard=board;index=indexMeasureSearch(board);}
    const q=input.value.trim();
    if(!q){status.textContent='Gõ vài ký tự để xem gợi ý.';return;}
    hits=suggestMeasureSearch(index,q);
    for(const [i,hit] of hits.entries()){
      const item=document.createElement('li');item.id=`measure-option-${i}`;
      item.setAttribute('role','option');item.setAttribute('aria-selected','false');
      const badge=document.createElement('span');badge.className='kind '+hit.kind;
      badge.textContent=hit.kind==='part'?'Linh kiện':'Net';
      const entry=document.createElement('span');entry.className='entry';entry.textContent=hit.name;
      const detail=document.createElement('span');detail.className='detail';detail.textContent=hit.detail;
      entry.append(detail);item.append(badge,entry);
      item.addEventListener('click',()=>pick(hit));
      list.append(item);
    }
    list.hidden=hits.length===0;
    input.setAttribute('aria-expanded',String(hits.length>0));
    status.textContent=hits.length ? `${hits.length} gợi ý. Chạm để mở; ↑/↓ và Enter cũng dùng được.` : 'Không có tên khớp trên bo này.';
  }
  function updateBoard() {
    const active=boardStore.activeTab,raw=boardStore.rawBoard;
    input.disabled=!raw;clear.disabled=!raw;
    const name=raw && active?.fileName?'Bo đang mở: '+active.fileName:EMPTY;
    if(boardName.textContent!==name)boardName.textContent=name;
    if(scope!==boardStore.activeTabId || raw!==scopedBoard){
      scope=boardStore.activeTabId;scopedBoard=raw;indexedBoard=null;index=[];input.value='';clearSuggestions();
      status.textContent=raw?'Bo đã đổi. Gõ để tìm trên bo mới.':EMPTY;
    } else if(!form.hidden && indexedBoard && indexedBoard!==boardStore.board) renderSuggestions();
  }
  function updateViewport() {
    // On Android/iOS the soft keyboard can shrink only the visual viewport.
    // Keep the dropdown above it, without interpreting pinch zoom as typing.
    const v=window.visualViewport;
    const measured=v && v.scale<=1.02 ? v : null;
    const keyboard=measured ? Math.max(0,window.innerHeight-measured.height-measured.offsetTop) : 0;
    holder.style.bottom=!form.hidden && keyboard>0 ? (keyboard+8)+'px' : '54px';
    holder.style.setProperty('--measure-vh',(measured?.height??window.innerHeight)+'px');
  }
  function setOpen(value:boolean) {
    form.hidden=!value;open.hidden=value;open.setAttribute('aria-expanded',String(value));
    updateViewport();
    if(value){updateBoard();renderSuggestions();if(scopedBoard)input.focus();}
    else {clearSuggestions();open.focus();}
  }
  function pick(hit:MeasureSearchHit) {
    const active=boardStore.activeTab,board=boardStore.board;
    if(!active || !board || active.id!==scope || boardStore.rawBoard!==scopedBoard ||
       board!==indexedBoard){updateBoard();renderSuggestions();return;}
    if(hit.kind==='part'){
      const p=hit.partIndex==null?undefined:board.parts[hit.partIndex];
      if(!p || p.hidden || p.name!==hit.name || hit.partIndex==null){renderSuggestions();return;}
      const raw=boardStore.rawBoard!;
      const count=raw.parts.filter(part=>part.name.toUpperCase()===p.name.toUpperCase()).length;
      ensureBoardPanel(active.id,active.fileName);
      getDockviewApi()?.getPanel(boardPanelId(active.id))?.api.setActive();
      if(count===1) boardStore.focusPart(p.name,{cause:'search'});
      else {
        boardStore.setSideVisibility(active.id,p.side!=='bottom',p.side!=='top');
        boardStore.selectPart(hit.partIndex,{cause:'search'});
        boardStore.focusPoint({x:(p.bounds.minX+p.bounds.maxX)/2,y:(p.bounds.minY+p.bounds.maxY)/2});
      }
    } else {
      const n=board.nets.get(hit.name);
      const pins=(n?.pinIndices??[]).flatMap(({partIndex,pinIndex})=>{
        const p=board.parts[partIndex],pin=p?.pins[pinIndex];
        return p&&!p.hidden&&pin?.net===hit.name?[pin]:[];
      });
      if(!pins.length){renderSuggestions();return;}
      ensureBoardPanel(active.id,active.fileName);
      getDockviewApi()?.getPanel(boardPanelId(active.id))?.api.setActive();
      boardStore.setSideVisibility(active.id,pins.some(p=>p.side==='top'),pins.some(p=>p.side==='bottom'));
      boardStore.focusNet(hit.name,{cause:'search'});
    }
    setOpen(false);
    boardStore.addToast((hit.kind==='part'?'Linh kiện: ':'Net: ')+hit.name+' · '+hit.detail,'info',undefined,5000);
  }
  open.onclick=()=>setOpen(true);
  close.onclick=()=>setOpen(false);
  clear.onclick=()=>{input.value='';renderSuggestions();input.focus();};
  input.addEventListener('input',renderSuggestions);
  form.addEventListener('keydown',event=>{
    event.stopPropagation();
    if(event.key==='Escape'){event.preventDefault();setOpen(false);return;}
    if(event.target!==input || !hits.length || (event.key!=='ArrowDown' && event.key!=='ArrowUp'))return;
    event.preventDefault();
    const i=selected<0?(event.key==='ArrowDown'?0:hits.length-1):
      (selected+(event.key==='ArrowDown'?1:-1)+hits.length)%hits.length;
    setSelection(i,true);
  });
  form.onsubmit=event=>{
    event.preventDefault();
    if(selected>=0 && hits[selected]){pick(hits[selected]);return;}
    const exact=hits.filter(hit=>hit.key===input.value.trim().toUpperCase());
    if(exact.length===1)pick(exact[0]);
    else if(!exact.length && hits.length===1)pick(hits[0]);
    else if(hits.length)status.textContent='Chọn một gợi ý để tránh nhầm linh kiện với net.';
  };
  window.visualViewport?.addEventListener('resize',updateViewport);
  window.visualViewport?.addEventListener('scroll',updateViewport);
  boardStore.subscribe(updateBoard);updateBoard();updateViewport();
}
