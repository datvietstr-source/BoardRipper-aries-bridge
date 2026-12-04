/**
 * Aries BoardRipper Lite Bridge v2.1
 * Always-on local pin/net bridge; auto-transfer only after explicit MCP pairing.
 * Verified against BoardRipper's boardStore + parsers/types.ts (2026-12-04).
 * The receiver must be deployed separately before HTTPS pairing works.
 */
import { boardStore } from './store/board-store';
import type { BoardData } from './parsers/types';
import { measurementBoardFingerprint, rememberMeasurementBoard } from './aries-board-identity';

const RECEIVER = 'https://tro-ly-phan-cung-ai-mcp.onrender.com';
const SESSION_TTL_MS = 600_000;

type BridgeRecord = {
  component: string;
  pin: string;
  net: string;
  side: 'TOP' | 'BOTTOM' | 'UNKNOWN';
  source: 'boardripper-lite-user-selection';
};
type Pairing = { session_token: string; expires_seconds: number; board_context?: boolean; measurement_links?: boolean; net_index?: boolean };
type ActiveBoard = { id: string; file_name: string; revision: string | null };
type Snapshot = { board: ActiveBoard | null; selection: BridgeRecord | null; raw: BoardData | null; tabId: number | null };

function getBoard(): ActiveBoard | null {
  const tab = boardStore.activeTab;
  const board = boardStore.board;
  if (!tab || !board || !tab.fileName) return null;
  const revision = board.revisions?.find(r => r.index === board.activeRevision);
  return { id: `${tab.id}:${revision?.index ?? 0}`, file_name: tab.fileName,
    revision: revision?.label ?? null };
}

type NetRow = [net: string, component: string, pin: string, side: 'TOP' | 'BOTTOM',
  kind: 'pin' | 'test' | 'resistor' | 'unaddressable', area: number];
const MAX_INDEX_BODY = 768 * 1024;
const MAX_INDEX_ROWS = 14000;
const safeIndexText = (s: string) => s.length > 0 && s.length <= 100 &&
  [...s].every(ch=>ch.charCodeAt(0)>=32 && ch.charCodeAt(0)!==127);

/** Compact electrical names only. Coordinates, file bytes, schematic and geometry stay local. */
export function compactNetRows(board: BoardData): NetRow[] {
  const rows: NetRow[] = [];
  const names = new Map<string,number>();
  for (const part of board.parts) {
    const key=part.name.trim().toUpperCase();
    names.set(key,(names.get(key)??0)+1);
  }
  for (const [name, net] of board.nets) {
    if (!safeIndexText(name) || name !== name.trim()) continue;
    const seen = new Set<string>();
    for (const {partIndex,pinIndex} of net.pinIndices) {
      const key = partIndex+':'+pinIndex;
      if (seen.has(key)) continue;
      seen.add(key);
      const part = board.parts[partIndex], pin = part?.pins[pinIndex];
      if (!part || part.hidden || !pin || pin.net !== name) continue;
      const component = part.name.trim(), label = pin.number.trim() || pin.name.trim();
      if (!safeIndexText(component) || !safeIndexText(label) ||
          (pin.side !== 'top' && pin.side !== 'bottom')) continue;
      const box = pin.padBounds;
      const derivedArea = box ? (box.maxX-box.minX)*(box.maxY-box.minY) : 0;
      // Only a coarse, non-spatial ranking derived from the visible pad.
      const area = Number.isFinite(derivedArea) ? Math.min(1_000_000, Math.max(0,Math.round(derivedArea/100))) : 0;
      const addressable = names.get(component.toUpperCase())===1 &&
        part.pins.filter(p=>(p.number.trim()||p.name.trim())===label).length===1;
      const kind = !addressable ? 'unaddressable' : /^(?:TP|TESTPOINT)[_.-]?\d+[A-Z]?$/i.test(component) ? 'test' :
        /^(?:R|NR|PR)[_.-]?\d+[A-Z]?$/i.test(component) && part.pins.length===2
        && (part.type==='smd' || part.type==='throughhole') && part.pins.filter(p=>p.net===name).length===1
        && area>0 && Number.isFinite(pin.position.x) && Number.isFinite(pin.position.y) ? 'resistor' : 'pin';
      const side=(pin.side==='top')===(board.primarySide!=='bottom')?'TOP':'BOTTOM';
      rows.push([name, component, label, side, kind, area]);
      if (rows.length > MAX_INDEX_ROWS) throw new Error('Bo vượt giới hạn đồng bộ; em chưa gửi dữ liệu.');
    }
  }
  return rows;
}

function getSelected(): BridgeRecord | null {
  const board = boardStore.board;
  const selection = boardStore.selection;
  if (!board || selection.partIndex == null || selection.pinIndex == null) return null;
  const part = board.parts[selection.partIndex];
  const pin = part?.pins[selection.pinIndex];
  if (!part || !pin || !part.name || !pin.net) return null;
  const pinId = String(pin.number || pin.name || '').trim();
  if (!pinId) return null;
  return {
    component: part.name.trim(),
    pin: pinId,
    net: pin.net.trim(),
    side: pin.side === 'top' ? 'TOP' : pin.side === 'bottom' ? 'BOTTOM' : 'UNKNOWN',
    source: 'boardripper-lite-user-selection'
  };
}

async function postJson(path: string, payload: object): Promise<any> {
  const response = await fetch(RECEIVER + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'omit',
    cache: 'no-store'
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${text.slice(0, 100)}`);
  return JSON.parse(text);
}

export function installAriesBridge(): void {
  if (document.getElementById('aries-bridge-root')) return;

  const holder = document.createElement('div');
  holder.id = 'aries-bridge-root';
  holder.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483000;font-family:system-ui,sans-serif;color:#fff;';
  const shadow = holder.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
    button {cursor:pointer;border:1px solid #5377ae;background:#0c3161;color:white;
      border-radius:9px;padding:9px;font-size:13px;}
    button:disabled {opacity:.5}
    #panel {background:#09192d;border:1px solid #2e6899;padding:12px;border-radius:12px;
      width:min(300px,calc(100vw - 40px));box-shadow:0 4px 20px #0009;}
    .line {display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;}
    #state {font-size:12px;white-space:pre-wrap;word-break:break-word;margin-top:8px;}
    #selected {font-size:13px;word-break:break-word;}
    #token {font-size:11px;word-break:break-all;}
    #open {background:#0e5488;}
    label {font-size:12px;}
  `;
  shadow.appendChild(style);
  const openBtn = document.createElement('button');
  openBtn.id = 'open';
  openBtn.textContent = 'Aries Bridge';
  shadow.appendChild(openBtn);
  const panel = document.createElement('div');
  panel.id = 'panel';
  panel.hidden = true;
  shadow.appendChild(panel);
  const heading = document.createElement('strong');
  heading.textContent = 'Aries · Pin / Net Bridge';
  panel.appendChild(heading);
  const description = document.createElement('p');
  description.textContent = 'Sau khi kết nối, chia sẻ tên file, revision nếu có, dấu nhận diện bo và chân/net đã chọn. Không gửi nội dung file.';
  description.style.fontSize = '12px';
  panel.appendChild(description);
  const active = document.createElement('div');
  active.style.cssText = 'font-size:12px;overflow-wrap:anywhere;margin-bottom:6px;';
  panel.appendChild(active);
  const selected = document.createElement('div');
  selected.id = 'selected';
  selected.textContent = 'Chưa chọn chân';
  panel.appendChild(selected);
  const controls = document.createElement('div');
  controls.className = 'line';
  panel.appendChild(controls);
  const copyBtn = document.createElement('button');
  copyBtn.textContent = 'Sao chép chân/net';
  controls.appendChild(copyBtn);
  const pairBtn = document.createElement('button');
  pairBtn.textContent = 'Kết nối MCP';
  controls.appendChild(pairBtn);
  const sendBtn = document.createElement('button');
  sendBtn.textContent = 'Gửi chân đã chọn';
  controls.appendChild(sendBtn);
  const indexBtn = document.createElement('button');
  indexBtn.textContent = 'Đồng bộ net/chân';
  indexBtn.title = 'Gửi tạm tên net và chân đã giải mã đi kèm với phiên; không gửi file bo.';
  indexBtn.hidden = true;
  controls.appendChild(indexBtn);
  const token = document.createElement('div');
  token.id = 'token';
  panel.appendChild(token);
  const tokenCopyBtn = document.createElement('button');
  tokenCopyBtn.textContent = 'Sao chép mã phiên';
  tokenCopyBtn.hidden = true;
  panel.appendChild(tokenCopyBtn);
  const alwaysOnNote = document.createElement('p');
  alwaysOnNote.style.fontSize = '12px';
  alwaysOnNote.textContent = 'Bridge luôn bật. Tự gửi chân/net sau khi bạn nhấn Kết nối MCP và phiên còn hiệu lực.';
  panel.appendChild(alwaysOnNote);
  const status = document.createElement('div');
  status.id = 'state';
  status.setAttribute('role', 'status');
  status.textContent = 'Chưa kết nối. Có thể sao chép dữ liệu trực tiếp.';
  panel.appendChild(status);
  const closeBtn = document.createElement('button');
  closeBtn.textContent = 'Đóng';
  closeBtn.style.marginTop = '8px';
  panel.appendChild(closeBtn);
  document.body.appendChild(holder);

  let pairedToken: string | null = null;
  let expiry = 0;
  let lastKey = '';
  let boardAware = false;
  let measureLinks = false;
  let netIndex = false;
  let sharedRaw: BoardData | null = null;
  let sharedSignature: string | null = null;
  let lastRaw: BoardData | null = null;
  let sending = false;
  let queued: Snapshot | undefined;
  const snapshot = (): Snapshot => {
    const board = getBoard();
    return { board, selection: board ? getSelected() : null, raw: boardStore.rawBoard, tabId: boardStore.activeTabId };
  };
  const show = () => {
    const state = snapshot();
    const { board, selection: record } = state;
    active.textContent = board
      ? `Bo đang mở: ${board.file_name} · ${board.revision ?? 'chưa xác minh revision'}`
      : 'Chưa mở boardview';
    selected.textContent = record
      ? `${record.component} · ${record.pin} · ${record.net} · ${record.side}`
      : 'Chưa chọn chân hợp lệ';
    const key = JSON.stringify([board, record]);
    if (lastKey === key && lastRaw === state.raw) return;
    lastRaw = state.raw;
    lastKey = key;
    if (pairedToken && Date.now() < expiry) void send(state);
  };
  const send = async (state: Snapshot) => {
    if (!pairedToken || Date.now() >= expiry) {
      status.textContent = 'Phiên chưa mở hoặc hết hạn; nhấn Kết nối MCP.';
      return;
    }
    if (!boardAware && !state.selection) return; // compatible with the old receiver
    queued = state;
    if (sending) return;
    sending = true;
    try {
      while (queued && pairedToken && Date.now() < expiry) {
        const current = queued;
        const sentToken: string = pairedToken;
        queued = undefined;
        try {
          const signature = measureLinks && current.raw ? await measurementBoardFingerprint(current.raw) : null;
          if (sentToken !== pairedToken || Date.now() >= expiry) continue;
          // Coalesce selections made while hashing; never publish a superseded board.
          if (queued) continue;
          const entry = current.tabId === boardStore.activeTabId
            ? boardStore.openBoardEntries().find(e => e.active) : undefined;
          if (signature && entry && current.raw && current.raw === boardStore.rawBoard) {
            rememberMeasurementBoard(signature, { ...entry, revisionIndex: current.raw.activeRevision ?? null });
          }
          const board = current.board && signature
            ? { ...current.board, fingerprint: signature } : current.board;
          await postJson('/bridge/selection', { session_token: sentToken,
            selection: current.selection, ...(boardAware ? { board } : {}) });
          if (pairedToken === sentToken) {
            sharedRaw = current.raw;
            sharedSignature = signature;
            status.textContent = current.selection
              ? `Đã gửi: ${current.selection.component} / ${current.selection.pin} / ${current.selection.net}`
              : current.board ? 'Đã đồng bộ bo; chưa chọn chân.' : 'Đã đồng bộ: chưa mở bo.';
          }
        } catch (e) {
          if (pairedToken === sentToken)
            status.textContent = `Chưa đồng bộ với MCP: ${String(e)}. Kết nối lại trước khi dùng dữ liệu trên chat.`;
        }
      }
    } finally {
      sending = false;
    }
  };

  openBtn.onclick = () => { panel.hidden = !panel.hidden; show(); };
  closeBtn.onclick = () => { panel.hidden = true; };
  copyBtn.onclick = async () => {
    const record = getSelected();
    if (!record) { status.textContent = 'Hãy chọn một chân có net trước.'; return; }
    try {
      await navigator.clipboard.writeText(
        `${record.component} | ${record.pin} | ${record.net} | ${record.side}`
      );
      status.textContent = 'Đã sao chép: ' + record.component + ' / ' + record.pin + ' / ' + record.net;
    } catch (e) {
      status.textContent = 'Trình duyệt không cho sao chép: ' + String(e);
    }
  };
  pairBtn.onclick = async () => {
    try {
      const data = await postJson('/bridge/session', {}) as Pairing;
      if (!data.session_token || typeof data.expires_seconds !== 'number')
        throw new Error('Dữ liệu phiên không hợp lệ');
      queued = undefined;
      boardAware = data.board_context === true;
      measureLinks = boardAware && data.measurement_links === true;
      netIndex = measureLinks && data.net_index === true;
      indexBtn.hidden = !netIndex;
      sharedRaw = null;
      sharedSignature = null;
      pairedToken = data.session_token;
      expiry = Date.now() + Math.min(data.expires_seconds * 1000, SESSION_TTL_MS);
      token.textContent = 'Mã phiên: ' + pairedToken;
      tokenCopyBtn.hidden = false;
      status.textContent = 'Đã kết nối: Mã phiên là bí mật.';
      void send(snapshot());
    } catch (e) {
      status.textContent = 'Chưa kết nối MCP: ' + String(e) +
        '. Cần triển khai Bridge Receiver lên Render trước.';
    }
  };
  indexBtn.onclick = async () => {
    const paired = pairedToken, raw = boardStore.rawBoard, board = boardStore.board;
    const fingerprint = sharedSignature;
    if (!netIndex || !paired || Date.now()>=expiry || !raw || !board) {
      status.textContent = 'Hãy mở đúng bo và kết nối MCP lại trước.'; return;
    }
    if (!fingerprint || raw !== sharedRaw) {
      status.textContent = 'Đang nhận diện bo mới. Chờ dòng Đã đồng bộ rồi thử lại.'; return;
    }
    if (!window.confirm('Chia sẻ tên linh kiện, nhãn chân, mặt bo và tên net của bo đang mở trong phiên MCP này? Không gửi file bo, tọa độ pad hay sơ đồ. Dữ liệu tự hết hạn cùng mã phiên.')) return;
    indexBtn.disabled = true;
    try {
      const rows = compactNetRows(board);
      if (!rows.length) { status.textContent = 'Không có chân/net để đồng bộ.'; return; }
      const payload={session_token:paired,board_fingerprint:fingerprint,rows};
      if(new TextEncoder().encode(JSON.stringify(payload)).byteLength>MAX_INDEX_BODY){
        status.textContent = 'Bo vượt dung lượng đồng bộ. Chưa gửi dữ liệu.';return;
      }
      if (paired !== pairedToken || raw !== boardStore.rawBoard) {
        status.textContent = 'Bo hoặc phiên đã đổi. Chưa gửi dữ liệu.';return;
      }
      const result=await postJson('/bridge/net-index',payload);
      if (paired===pairedToken && raw===boardStore.rawBoard)
        status.textContent = `Đã đồng bộ ${result.nets} net / ${result.pins} chân. Dùng mã phiên này trong chat.`;
    } catch(e) {
      status.textContent = 'Chưa đồng bộ net/chân: ' + String(e);
    } finally { indexBtn.disabled = false; }
  };
  tokenCopyBtn.onclick = async () => {
    if (pairedToken) {
      try { await navigator.clipboard.writeText(pairedToken); status.textContent = 'Đã sao chép mã phiên.'; }
      catch(e) { status.textContent = 'Không sao chép được mã phiên: ' + String(e); }
    }
  };
  sendBtn.onclick = () => {
    const record = getSelected();
    if (!record) { status.textContent = 'Hãy chọn một chân có net trước.'; return; }
    void send(snapshot());
  };
  boardStore.subscribe(show);
  show();
}
