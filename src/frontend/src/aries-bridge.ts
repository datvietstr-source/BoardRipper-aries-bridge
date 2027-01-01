/**
 * Aries BoardRipper Lite Bridge
 * Always-on local pin/net bridge; auto-transfer only after explicit MCP pairing.
 * Verified against BoardRipper's boardStore + parsers/types.ts (2026-12-04).
 * The receiver must be deployed separately before HTTPS pairing works.
 */
import { copyText } from './clipboard';
import { boardStore } from './store/board-store';
import type { BoardData, Pin } from './parsers/types';
import { measurementBoardFingerprint, rememberMeasurementBoard } from './aries-board-identity';

const RECEIVER = 'https://tro-ly-phan-cung-ai-mcp.onrender.com';
const SESSION_TTL_MS = 600_000;
const REVOKE_PATH = '/bridge/selection?revoke=1';
const RATE_RETRIES = 2;

type BridgeRecord = {
  component: string;
  pin: string;
  net: string;
  side: 'TOP' | 'BOTTOM' | 'UNKNOWN';
  source: 'boardripper-lite-user-selection';
};
type Mode = 'auto' | 'selection_only';
type Pairing = { status: string; mode: Mode; net_index_chunks: boolean; session_token: string; expires_seconds: number; board_context?: boolean; measurement_links?: boolean; net_index?: boolean };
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
const MAX_INDEX_ROWS = 14_000;
const MAX_BOARD_ROWS = 100_000;
const MAX_BOARD_BYTES = 8 * 1024 * 1024;
const MAX_CHUNKS = 16;
const safeIndexText = (s: string) => s.length > 0 && s.length <= 100 &&
  [...s].every(ch=>ch.charCodeAt(0)>=32 && ch.charCodeAt(0)!==127);

// Match the viewer's Top button, even when the file labels that side 'bottom'.
function bridgeSide(side: Pin['side'], primarySide: BoardData['primarySide']): BridgeRecord['side'] {
  if (side !== 'top' && side !== 'bottom') return 'UNKNOWN';
  const top = primarySide === 'bottom' ? 'bottom' : 'top';
  return side === top ? 'TOP' : 'BOTTOM';
}

/** Compact electrical names only. Coordinates, file bytes, schematic and geometry stay local. */
export function compactNetRows(board: BoardData): NetRow[] {
  const rows: NetRow[] = [];
  const names = new Map<string,number>();
  for (const part of board.parts) {
    const key=part.name.trim().toUpperCase();
    names.set(key,(names.get(key)??0)+1);
  }
  // Avoid scanning every pin on large ICs once per net entry.
  const pinLabelCounts = new Map<number, Map<string, number>>();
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
      const side = bridgeSide(pin.side, board.primarySide);
      if (!safeIndexText(component) || !safeIndexText(label) || side === 'UNKNOWN') continue;
      const box = pin.padBounds;
      const derivedArea = box ? (box.maxX-box.minX)*(box.maxY-box.minY) : 0;
      // Only a coarse, non-spatial ranking derived from the visible pad.
      const area = Number.isFinite(derivedArea) ? Math.min(1_000_000, Math.max(0,Math.round(derivedArea/100))) : 0;
      let labels = pinLabelCounts.get(partIndex);
      if (!labels) {
        labels = new Map();
        for (const p of part.pins) {
          const pinLabel = p.number.trim() || p.name.trim();
          labels.set(pinLabel, (labels.get(pinLabel) ?? 0) + 1);
        }
        pinLabelCounts.set(partIndex, labels);
      }
      const addressable = names.get(component.toUpperCase())===1 && labels.get(label)===1;
      const kind = !addressable ? 'unaddressable' : /^(?:TP|TESTPOINT)[_.-]?\d+[A-Z]?$/i.test(component) ? 'test' :
        /^(?:R|NR|PR)[_.-]?\d+[A-Z]?$/i.test(component) && part.pins.length===2
        && (part.type==='smd' || part.type==='throughhole') && part.pins.filter(p=>p.net===name).length===1
        && area>0 && Number.isFinite(pin.position.x) && Number.isFinite(pin.position.y) ? 'resistor' : 'pin';
      rows.push([name, component, label, side, kind, area]);
      if (rows.length > MAX_BOARD_ROWS) throw new Error('Bo vượt 100.000 bản ghi chân/net.');
    }
  }
  return rows;
}

export function getSelected(): BridgeRecord | null {
  const board = boardStore.board;
  const selection = boardStore.selection;
  if (!board || selection.partIndex == null || selection.pinIndex == null) return null;
  const part = board.parts[selection.partIndex];
  const pin = part?.pins[selection.pinIndex];
  if (!part || part.hidden || !pin || !part.name || !pin.net) return null;
  const component = part.name.trim(), pinId = pin.number.trim() || pin.name.trim(), net = pin.net.trim();
  if (![component, pinId, net].every(safeIndexText)) return null;
  return {
    component, pin: pinId, net,
    side: bridgeSide(pin.side, board.primarySide),
    source: 'boardripper-lite-user-selection'
  };
}

class IndexUnavailable extends Error {}
class TransientFailure extends Error {}
class UnsupportedMode extends Error {}
class SessionGone extends Error {}

type Packet = { session_token: string; board_fingerprint: string; rows: NetRow[]; offset?: number; total?: number };

// Preserve the small-board envelope. Larger boards carry sequential offsets.
// Count UTF-8 bytes of the actual JSON, including escaped labels and commas.
function indexPackets(token: string, signature: string, rows: NetRow[]): Packet[] {
  const base = { session_token: token, board_fingerprint: signature };
  const encoder = new TextEncoder();
  const size = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
  if (rows.length <= MAX_INDEX_ROWS && size({ ...base, rows }) <= MAX_INDEX_BODY)
    return [{ ...base, rows }];
  const packets: Packet[] = [];
  let offset = 0, bytes = 0;
  while (offset < rows.length) {
    const packet: Packet = { ...base, offset, total: rows.length, rows: [] };
    let length = size(packet);
    while (offset < rows.length && packet.rows.length < MAX_INDEX_ROWS) {
      const extra = size(rows[offset]) + (packet.rows.length ? 1 : 0);
      if (length + extra > MAX_INDEX_BODY) break;
      packet.rows.push(rows[offset++]);
      length += extra;
    }
    if (!packet.rows.length) throw new IndexUnavailable('Một dòng vượt 768 KiB.');
    bytes += length;
    if (bytes > MAX_BOARD_BYTES || packets.length >= MAX_CHUNKS)
      throw new IndexUnavailable('Chỉ mục vượt giới hạn 8 MiB hoặc 16 gói.');
    packets.push(packet);
  }
  return packets;
}

class RateLimited extends Error {
  retryMs: number;
  constructor(response: Response, seconds: unknown) {
    super('Đã hết lượt gửi MCP. Vui lòng chờ trước khi thử lại.');
    const header = response.headers.get('Retry-After')?.trim();
    const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 :
      header && header.endsWith('GMT') ? Date.parse(header) - Date.now() : NaN;
    const fallback = typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : 60_000;
    this.retryMs = Math.max(1000, Number.isFinite(delay) ? delay : fallback);
  }
}

function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function postJson(path: string, payload: object, signal: AbortSignal): Promise<any> {
  const response = await fetch(RECEIVER + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(path === '/bridge/session' ? 85_000 : 25_000)])
  });
  const text = await response.text();
  if (!response.ok) {
    let error;
    try { error = JSON.parse(text); } catch { /* Proxy error without JSON. */ }
    const code = error?.code;
    if (path === '/bridge/net-index' && code === 'NET_INDEX_CAPACITY')
      throw new IndexUnavailable('Máy chủ đã đủ dung lượng đồng bộ.');
    if (response.status === 429 || code === 'RATE_LIMIT')
      throw new RateLimited(response, error?.retry_after_seconds);
    if ((path === '/bridge/selection' || path === REVOKE_PATH) && code === 'SESSION_EXPIRED_OR_NOT_FOUND' && response.status === 404)
      throw new SessionGone('Mã phiên đã hết hạn hoặc bị thu hồi.');
    if (path === '/bridge/session' && code === 'INVALID_SESSION_MODE')
      throw new UnsupportedMode('Máy chủ chưa hỗ trợ đồng bộ tự động.');
    if (path === '/bridge/net-index') {
      if (response.status === 413) throw new IndexUnavailable('Chỉ mục vượt dung lượng máy chủ.');
      if (response.status >= 500) throw new TransientFailure('Lỗi tạm thời khi gửi chỉ mục.');
      if (code === 'UNEXPECTED_CHUNK') throw new IndexUnavailable('Máy chủ không còn gói trước đó.');
      if (response.status === 400) throw new IndexUnavailable('Máy chủ từ chối dữ liệu chỉ mục.');
    }
    throw new Error(`Máy chủ báo HTTP ${response.status}.`);
  }
  return JSON.parse(text);
}

// Calling write() on the click preserves the browser's user gesture while
// the receiver creates and synchronizes the session. No clipboard text is
// produced until the receiver acknowledges the requested scope.
function reserveSessionClipboard() {
  if (typeof ClipboardItem !== 'function' || !navigator.clipboard?.write) return null;
  let resolve!: (blob: Blob) => void, reject!: (reason: Error) => void;
  const blob = new Promise<Blob>((yes, no) => { resolve = yes; reject = no; });
  void blob.catch(() => {});
  try {
    const written = navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
      .then(() => true, () => false);
    return { written, copy: (text: string) => resolve(new Blob([text], { type: 'text/plain' })),
      cancel: () => reject(new Error('Phiên chưa đồng bộ.')) };
  } catch { return null; }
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
      max-height:calc(100dvh - 96px);overflow:auto;width:min(300px,calc(100vw - 40px));box-shadow:0 4px 20px #0009;}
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
  openBtn.textContent = 'Menu Trợ Lý';
  shadow.appendChild(openBtn);
  const panel = document.createElement('div');
  panel.id = 'panel';
  panel.hidden = true;
  shadow.appendChild(panel);
  const heading = document.createElement('strong');
  heading.textContent = 'Trợ Lý Bo Mạch · Net/chân';
  panel.appendChild(heading);
  const description = document.createElement('p');
  description.textContent = 'Khi bấm kết nối, bạn đồng ý gửi cho máy chủ MCP tên file, ID, revision và dấu nhận diện bo. Chỉ mục net/chân toàn bo được gửi một lần. Chân đang chọn (linh kiện, số chân, net, mặt bo) được gửi ngay và mỗi khi đổi lựa chọn, tối đa 10 phút. Nếu đồng bộ không thành công, phiên tự chuyển sang chỉ chia sẻ chân đang chọn. Không gửi file, tọa độ hay sơ đồ.';
  description.style.fontSize = '12px';
  panel.appendChild(description);
  const active = document.createElement('div');
  active.style.cssText = 'font-size:12px;overflow-wrap:anywhere;margin-bottom:6px;';
  panel.appendChild(active);
  const localReady = document.createElement('div');
  localReady.id = 'net-ready';
  localReady.style.cssText = 'font-size:12px;margin-bottom:6px;';
  localReady.setAttribute('role', 'status');
  panel.appendChild(localReady);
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
  const stopBtn = document.createElement('button');
  stopBtn.textContent = 'Ngừng chia sẻ';
  stopBtn.hidden = true;
  controls.appendChild(stopBtn);
  const sendBtn = document.createElement('button');
  sendBtn.textContent = 'Gửi chân đã chọn';
  controls.appendChild(sendBtn);
  const scope = document.createElement('p');
  scope.id = 'scope';
  scope.style.fontSize = '12px';
  scope.setAttribute('role', 'status');
  const limits = 'Chế độ chỉ chân đang chọn không hỗ trợ tra cứu toàn bo, liệt kê chân cùng net hoặc đề xuất điểm đo.';
  scope.textContent = limits;
  panel.appendChild(scope);
  const token = document.createElement('div');
  token.id = 'token';
  panel.appendChild(token);
  const tokenCopyBtn = document.createElement('button');
  tokenCopyBtn.textContent = 'Sao chép mã phiên';
  tokenCopyBtn.hidden = true;
  panel.appendChild(tokenCopyBtn);
  const alwaysOnNote = document.createElement('p');
  alwaysOnNote.style.fontSize = '12px';
  alwaysOnNote.textContent = 'Mã phiên tự sao chép sau khi xác nhận. Chỉ dán vào chat Trợ lý Bo Mạch. Đóng menu vẫn chia sẻ. Đổi bo hoặc revision cần kết nối lại.';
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

  type Operation = { controller: AbortController; expires: number };
  type Link = Operation & {
    mode: Mode; token: string; boardEpoch: number; signature: string;
    sending: boolean; force: boolean; ready: boolean; io: Promise<void>; lastSent: string;
    summary: string; expiryTimer?: ReturnType<typeof setTimeout>;
  };
  let link: Link | null = null;
  let connecting = false;
  let operation: Operation | null = null;
  let resumeAt = 0;
  let generation = 0;
  let boardEpoch = 0;
  let lastBoard: Snapshot | null = null;
  type Prepared = { rows: NetRow[]; signature: string | null; indexError?: string };
  let prepared: { start: () => void; result: Promise<Prepared> } | null = null;
  const noIndex: Prepared = { rows: [], signature: null };
  // Build the local electrical index as soon as a board appears, even if
  // the menu is closed. Only the current board is held in memory and HTTP
  // sharing remains exclusively behind the explicit MCP button.
  function prepareLocal(state: Snapshot) {
    prepared = null;
    const epoch = boardEpoch, raw = state.raw, board = boardStore.board;
    if (!raw || !state.board || !board) { localReady.textContent = ''; return; }
    localReady.textContent = 'Đang nhận diện net/chân trên máy…';
    let started = false;
    let finish!: (value: Prepared) => void;
    const result = new Promise<Prepared>(resolve => { finish = resolve; });
    function start() {
      if (started) return;
      started = true;
      if (epoch !== boardEpoch) { finish(noIndex); return; }
      void (async () => {
        // Identity is mandatory even when the optional electrical index fails.
        const signature = await measurementBoardFingerprint(raw!).catch(() => null);
        if (epoch !== boardEpoch) { finish(noIndex); return; }
        if (!signature) {
          localReady.textContent = 'Chưa tạo được dấu nhận diện của bo. Không thể kết nối MCP.';
          finish(noIndex);
          return;
        }
        try {
          const rows = compactNetRows(board!);
          if (!rows.length) throw new Error('Bo này không có net/chân hợp lệ để đồng bộ.');
          const nets = new Set(rows.map(row => row[0])).size;
          localReady.textContent = `Đã nhận ${nets} net / ${rows.length} chân trên máy.`;
          finish({ rows, signature });
        } catch (e) {
          const indexError = e instanceof Error ? e.message : 'Chưa đọc được net/chân.';
          localReady.textContent = indexError + ' Khi kết nối, chỉ chân đang chọn được chia sẻ.';
          finish({ rows: [], signature, indexError });
        }
      })();
    }
    prepared = { start, result };
    // Give BoardRipper a chance to draw the board before indexing large files.
    if (typeof requestIdleCallback === 'function') requestIdleCallback(start, { timeout: 700 });
    else setTimeout(start, 0);
  }
  const snapshot = (): Snapshot => {
    const board = getBoard();
    return { board, selection: board ? getSelected() : null, raw: boardStore.rawBoard, tabId: boardStore.activeTabId };
  };
  const keyFor = (record: BridgeRecord | null) => JSON.stringify(record);
  const live = (current: Link) =>
    link === current && current.boardEpoch === boardEpoch && Date.now() < current.expires;
  // The IP budget is shared across sessions. Keep its cooldown across a
  // reconnect, but never delay a terminal revocation behind a data upload.
  async function request(op: Operation, path: string, payload: () => object, action: string, stopId?: number) {
    const { signal } = op.controller;
    const stopping = path === REVOKE_PATH;
    let retryAt = stopping ? 0 : resumeAt;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const wait = retryAt - Date.now();
      if (wait > 0) {
        if (retryAt >= op.expires) throw new Error('Thời gian chờ vượt thời hạn phiên.');
        const seconds = Math.max(1, Math.round(wait / 1000));
        if (!stopping) status.textContent = `Hết lượt MCP. Chờ ${seconds} giây để ${action}.`;
        else if (generation === stopId)
          status.textContent = `Đã dừng gửi trên máy. Hết lượt thu hồi mã, sẽ thử lại sau ${seconds} giây.`;
        await waitForRetry(wait, signal);
      }
      signal.throwIfAborted();
      if (Date.now() >= op.expires) throw new Error('Đã hết thời gian chờ MCP.');
      try {
        return await postJson(path, payload(), signal);
      } catch (e) {
        signal.throwIfAborted();
        if (!(e instanceof RateLimited)) throw e;
        retryAt = Date.now() + e.retryMs + 100;
        if (!stopping) resumeAt = retryAt;
        if (attempt >= RATE_RETRIES) throw e;
      }
    }
  }

  async function revokeLink(old: Link, id: number, showResult: boolean) {
    const op = { controller: new AbortController(), expires: old.expires };
    const body = { session_token: old.token, board: null, selection: null };
    let confirmed = false;
    try {
      const ack = await request(op, REVOKE_PATH, () => body, 'thu hồi mã', showResult ? id : undefined);
      // Older receivers ignore the query and acknowledge the same terminal
      // null/null payload with just status + received.
      confirmed = ack?.status === 'OK' && ack.received === true && (ack.revoked === true || !('revoked' in ack));
    } catch (e) {
      confirmed = e instanceof SessionGone;
    }
    if (showResult && generation === id) status.textContent = confirmed
      ? 'Đã ngừng chia sẻ. Máy chủ xác nhận mã phiên không còn hiệu lực.'
      : 'Đã dừng gửi trên máy. Chưa xác nhận thu hồi, mã cũ có thể còn hiệu lực đến khi hết hạn.';
  }
  const clearLink = (message: string, revoke = false, showResult = false) => {
    const old = link;
    const id = ++generation;
    operation?.controller.abort();
    operation = null;
    link = null;
    if (old?.expiryTimer) clearTimeout(old.expiryTimer);
    if (revoke && old && Date.now() < old.expires) void revokeLink(old, id, showResult);
    openBtn.textContent = 'Menu Trợ Lý';
    scope.textContent = limits;
    stopBtn.hidden = true;
    token.textContent = '';
    tokenCopyBtn.hidden = true;
    status.textContent = message;
  };
  async function publishSelection(current: Link, downgrade = false) {
    let sent = '';
    const ack = await request(current, '/bridge/selection', () => {
      check(current);
      const state = snapshot();
      if (!state.board) throw new Error('Thiếu dấu nhận diện bo.');
      sent = keyFor(state.selection);
      current.force = false;
      return {
        session_token: current.token, selection: state.selection,
        ...(downgrade ? { mode: 'selection_only' } : {}),
        board: { ...state.board, fingerprint: current.signature },
      };
    }, downgrade ? 'chuyển sang chỉ chia sẻ chân' : 'gửi chân mới nhất');
    check(current);
    const expected = downgrade ? 'selection_only' : current.mode;
    if (ack?.status !== 'OK' || ack.received !== true || ack.mode !== expected ||
        ack.board_fingerprint !== current.signature ||
        (expected === 'selection_only' && ack.net_index_ready !== false && downgrade))
      throw new Error('Máy chủ chưa xác nhận bo và phạm vi chia sẻ.');
    current.mode = expected;
    current.lastSent = sent;
  }
  // Serialize selections and coalesce queued clicks without recomputing or
  // resending the index. A new board is never uploaded under the old code.
  const send = (force = false) => {
    const current = link;
    if (!current?.ready || !live(current)) return;
    current.force ||= force;
    if (current.sending) return;
    current.sending = true;
    current.io = current.io.then(async () => {
      while (live(current) && (current.force || keyFor(getSelected()) !== current.lastSent)) {
        await publishSelection(current);
        if (live(current)) status.textContent = current.summary + ' Đã cập nhật lựa chọn trên MCP.';
      }
    }).catch(e => {
      current.lastSent = '';
      if (!live(current)) return;
      if (e instanceof SessionGone) clearLink(e.message);
      else status.textContent = (e instanceof RateLimited ? e.message + ' ' : '') +
        'Chưa xác nhận thay đổi. MCP có thể còn chân cũ. Chọn lại chân hoặc ngừng chia sẻ.';
    }).finally(() => { current.sending = false; });
  };
  const show = () => {
    const state = snapshot();
    const { board, selection: record } = state;
    active.textContent = board ? `Bo đang mở: ${board.file_name} · ${board.revision ?? 'chưa xác minh revision'}` : 'Chưa mở boardview';
    selected.textContent = record ? `${record.component} · ${record.pin} · ${record.net} · ${record.side}` : 'Chưa chọn chân hợp lệ';
    const changed = !lastBoard || lastBoard.raw !== state.raw || lastBoard.tabId !== state.tabId || lastBoard.board?.id !== board?.id ||
      lastBoard.board?.file_name !== board?.file_name || lastBoard.board?.revision !== board?.revision;
    const previous = lastBoard?.selection ?? null;
    lastBoard = state;
    if (changed) {
      boardEpoch++;
      if (link || connecting) clearLink('Bo đã đổi. Bấm Kết nối MCP để lấy mã mới cho đúng bo.', true);
      prepareLocal(state);
      return;
    }
    if (keyFor(previous) !== keyFor(record)) send();
  };
  const check = (current: Link) => {
    if (!live(current)) throw new Error('Bo hoặc phiên đã đổi. Bấm Kết nối MCP lại.');
  };
  async function upload(current: Link, rows: NetRow[]) {
    const packets = indexPackets(current.token, current.signature, rows);
    const nets = new Set<string>();
    let sent = 0;
    for (const [i, packet] of packets.entries()) {
      const progress = () => `${Math.floor(sent * 100 / rows.length)}% · ${sent}/${rows.length} chân`;
      status.textContent = `Đang đồng bộ gói ${i + 1}/${packets.length} · ${progress()}`;
      let result;
      for (let attempt = 0; ; attempt++) {
        check(current);
        try {
          result = await request(current, '/bridge/net-index', () => packet, `gửi lại gói ${i + 1}/${packets.length}`);
          break;
        } catch (e) {
          check(current);
          if (e instanceof RateLimited) throw new IndexUnavailable(e.message);
          if (!(e instanceof TypeError || e instanceof TransientFailure ||
                (e instanceof Error && e.name === 'TimeoutError'))) throw e;
          if (attempt) throw new IndexUnavailable('Gửi chỉ mục bị gián đoạn.');
          status.textContent = `Đang gửi lại gói ${i + 1}/${packets.length} · ${progress()}`;
        }
      }
      check(current);
      if (result?.board_fingerprint !== current.signature) throw new Error('Máy chủ chưa xác nhận đúng bo.');
      sent += packet.rows.length;
      for (const row of packet.rows) nets.add(row[0]);
      if (result.status !== 'OK' || result.pins !== sent || result.nets !== nets.size ||
          result.complete !== (sent === rows.length))
        throw new IndexUnavailable('Máy chủ chưa xác nhận đủ dữ liệu.');
    }
    current.summary = `Đồng bộ 100% · ${nets.size} net / ${sent} chân (${packets.length} gói).`;
  }
  async function synchronize(current: Link, index: Prepared, reason: string) {
    const work = current.io.then(async () => {
      check(current);
      const sending = snapshot();
      if (!sending.board || !sending.raw) throw new Error('Hãy mở file boardview trước.');
      await publishSelection(current);
      check(current);
      if (current.mode === 'auto') {
        try {
          await upload(current, index.rows);
        } catch (e) {
          check(current);
          // Never downgrade on invalid identity, expiration or cancellation.
          if (!(e instanceof IndexUnavailable)) throw e;
          reason = e.message;
          status.textContent = reason + ' Đang chuyển sang chia sẻ chân đang chọn…';
          await publishSelection(current, true);
        }
      }
      check(current);
      if (current.mode === 'selection_only')
        current.summary = reason + ' Đã kết nối chỉ chia sẻ chân đang chọn.';
      const entry = boardStore.openBoardEntries().find(e => e.active);
      if (entry) rememberMeasurementBoard(current.signature, { ...entry, revisionIndex: sending.raw.activeRevision ?? null });
      current.ready = true;
    });
    current.io = work.catch(() => {});
    await work;
    check(current);
    openBtn.textContent = current.mode === 'selection_only' ? 'Menu Trợ Lý · Đang chia sẻ chân' : 'Menu Trợ Lý · Đang chia sẻ toàn bo';
    scope.textContent = current.mode === 'selection_only'
      ? 'Đang chia sẻ riêng chân đang chọn. Không tra cứu toàn bo, liệt kê chân cùng net hoặc đề xuất điểm đo.'
      : 'Đang chia sẻ toàn bo và chân đang chọn.';
    token.textContent = 'Mã phiên: ' + current.token;
    tokenCopyBtn.hidden = false;
    if (keyFor(getSelected()) !== current.lastSent) send();
  }
  async function copySession(current: Link, reserved: ReturnType<typeof reserveSessionClipboard>) {
    check(current);
    reserved?.copy(current.token);
    let copied = await reserved?.written;
    if (!copied && live(current)) {
      try { await copyText(current.token); copied = true; } catch { /* manual button remains available */ }
    }
    if (live(current) && !current.sending) status.textContent = current.summary +
      (copied ? ' Đã sao chép mã phiên. Dán mã vào chat.' : ' Trình duyệt chưa cho tự sao chép. Bấm Sao chép mã phiên.');
  }
  openBtn.onclick = () => { panel.hidden = !panel.hidden; show(); };
  closeBtn.onclick = () => { panel.hidden = true; };
  copyBtn.onclick = async () => {
    const record = getSelected();
    if (!record) { status.textContent = 'Hãy chọn một chân có net trước.'; return; }
    try {
      await copyText(`${record.component} | ${record.pin} | ${record.net} | ${record.side}`);
      status.textContent = 'Đã sao chép chân/net.';
    } catch { status.textContent = 'Trình duyệt không cho sao chép.'; }
  };
  stopBtn.onclick = () => {
    clearLink(link ? 'Đã dừng gửi trên máy. Đang thu hồi mã phiên…' : 'Đã hủy kết nối MCP.', true, true);
  };
  pairBtn.onclick = async () => {
    if (connecting) return;
    const state = snapshot();
    if (!state.raw || !state.board) { status.textContent = 'Chọn file boardview trước khi kết nối MCP.'; return; }
    clearLink('Đang kết nối MCP…', true);
    const epoch = boardEpoch, reserved = reserveSessionClipboard();
    let current: Link | null = null;
    const op = { controller: new AbortController(), expires: Date.now() + SESSION_TTL_MS };
    operation = op;
    stopBtn.hidden = false;
    connecting = pairBtn.disabled = true;
    try {
      const local = prepared;
      local?.start();
      const index = await (local?.result ?? noIndex);
      if (op.controller.signal.aborted || epoch !== boardEpoch) return;
      if (!index.signature) throw new Error('Chưa tạo được dấu nhận diện của bo.');
      let reason = index.indexError ?? '';
      let mode: Mode = reason ? 'selection_only' : 'auto';
      let data: Pairing;
      try {
        data = await request(op, '/bridge/session', () => ({ mode }), 'tạo phiên');
      } catch (e) {
        if (op.controller.signal.aborted || epoch !== boardEpoch || mode !== 'auto' || !(e instanceof UnsupportedMode)) throw e;
        reason = e.message;
        mode = 'selection_only';
        data = await request(op, '/bridge/session', () => ({ mode }), 'tạo phiên');
      }
      if (op.controller.signal.aborted || epoch !== boardEpoch) return;
      if (data?.status !== 'OK' || typeof data.session_token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(data.session_token)
          || !Number.isFinite(data.expires_seconds) || data.expires_seconds <= 0)
        throw new Error('Dữ liệu phiên không hợp lệ.');
      if (data.board_context !== true || data.measurement_links !== true)
        throw new Error('Máy chủ chưa hỗ trợ nhận diện bo. Không gửi dữ liệu.');
      if (data.mode !== mode || data.net_index !== (mode === 'auto') ||
          (mode === 'auto' && data.net_index_chunks !== true))
        throw new Error('Máy chủ chưa xác nhận chế độ kết nối. Không gửi dữ liệu.');
      const ttl = Math.min(data.expires_seconds * 1000, SESSION_TTL_MS);
      current = link = {
        mode, token: data.session_token, expires: Date.now() + ttl, boardEpoch: epoch,
        signature: index.signature,
        controller: op.controller, sending: false, force: false, ready: false, io: Promise.resolve(), lastSent: '', summary: '',
      };
      const expiresLink = current;
      current.expiryTimer = setTimeout(() => {
        if (link === expiresLink) clearLink('Mã phiên đã hết hạn. Bấm Kết nối MCP để lấy mã mới.');
      }, ttl);
      await synchronize(current, index, reason);
      await copySession(current, reserved);
    } catch (e) {
      if (op.controller.signal.aborted || epoch !== boardEpoch || (current && !live(current))) return;
      const reason = e instanceof Error && e.name !== 'TypeError' ? e.message : 'Không kết nối được máy chủ.';
      clearLink('Chưa kết nối MCP. ' + reason + ' Bấm Kết nối MCP để thử lại.', true);
    } finally {
      reserved?.cancel();
      connecting = pairBtn.disabled = false;
    }
  };
  tokenCopyBtn.onclick = async () => {
    const current = link;
    if (!current?.ready || !live(current)) return;
    await copySession(current, null);
  };
  sendBtn.onclick = () => {
    if (!getSelected()) { status.textContent = 'Hãy chọn một chân có net trước.'; return; }
    if (!link?.ready || !live(link)) { status.textContent = 'Bấm Kết nối MCP và chờ đồng bộ xong.'; return; }
    send(true);
  };
  boardStore.subscribe(show);
  show();
}
