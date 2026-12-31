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

async function postJson(path: string, payload: object): Promise<any> {
  const response = await fetch(RECEIVER + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(path === '/bridge/session' ? 85_000 : 25_000)
  });
  const text = await response.text();
  if (!response.ok) {
    let code: string | undefined;
    try { code = JSON.parse(text)?.code; } catch { /* Proxy error without JSON. */ }
    if (path === '/bridge/session' && code === 'INVALID_SESSION_MODE')
      throw new UnsupportedMode('Máy chủ chưa hỗ trợ đồng bộ tự động.');
    if (path === '/bridge/net-index') {
      if (response.status === 413) throw new IndexUnavailable('Chỉ mục vượt dung lượng máy chủ.');
      if (code === 'NET_INDEX_CAPACITY') throw new IndexUnavailable('Máy chủ đã đủ dung lượng đồng bộ.');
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

  type Link = {
    mode: Mode; token: string; expires: number; boardEpoch: number; signature: string;
    published: boolean; ready: boolean; io: Promise<void>; lastSent: string;
    summary: string; expiryTimer?: ReturnType<typeof setTimeout>;
  };
  let link: Link | null = null;
  let connecting = false;
  let cancelled = false;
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
  const clearLink = (message: string, revoke = false) => {
    const old = link;
    link = null;
    if (old?.expiryTimer) clearTimeout(old.expiryTimer);
    if (revoke && old?.published && Date.now() < old.expires) {
      // After pending writes, clear old context so an old code cannot resolve
      // the old board as the active board when the viewer changed tabs.
      void old.io.then(() => postJson('/bridge/selection', {
        session_token: old.token, board: null, selection: null,
      })).catch(() => {});
    }
    openBtn.textContent = 'Menu Trợ Lý';
    scope.textContent = limits;
    stopBtn.hidden = true;
    token.textContent = '';
    tokenCopyBtn.hidden = true;
    status.textContent = message;
  };
  async function publishSelection(current: Link, state: Snapshot, downgrade = false) {
    if (!state.board) throw new Error('Thiếu dấu nhận diện bo.');
    current.published = true;
    const ack = await postJson('/bridge/selection', {
      session_token: current.token, selection: state.selection,
      ...(downgrade ? { mode: 'selection_only' } : {}),
      board: { ...state.board, fingerprint: current.signature },
    });
    check(current);
    const expected = downgrade ? 'selection_only' : current.mode;
    if (ack?.status !== 'OK' || ack.received !== true || ack.mode !== expected ||
        ack.board_fingerprint !== current.signature ||
        (expected === 'selection_only' && ack.net_index_ready !== false && downgrade))
      throw new Error('Máy chủ chưa xác nhận bo và phạm vi chia sẻ.');
    current.mode = expected;
  }
  // Serialize selections and coalesce queued clicks without recomputing or
  // resending the index. A new board is never uploaded under the old code.
  const send = (force = false) => {
    const current = link;
    if (!current?.ready || !live(current)) return;
    current.io = current.io.then(async () => {
      if (!live(current) || !current.ready) return;
      const state = snapshot(), key = keyFor(state.selection);
      if (!force && key === current.lastSent) return;
      await publishSelection(current, state);
      current.lastSent = key;
      if (force) status.textContent = 'Đã gửi chân đang chọn.';
    }).catch(() => {
      // The write may have arrived even when its response was lost.
      current.lastSent = '';
      if (live(current)) status.textContent = 'Chưa xác nhận thay đổi. MCP có thể còn chân cũ. Chọn lại chân hoặc ngừng chia sẻ.';
    });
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
          result = await postJson('/bridge/net-index', packet);
          break;
        } catch (e) {
          check(current);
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
      await publishSelection(current, sending);
      check(current);
      current.lastSent = keyFor(sending.selection);
      if (current.mode === 'auto') {
        try {
          await upload(current, index.rows);
        } catch (e) {
          check(current);
          // Never downgrade on invalid identity, expiration or cancellation.
          if (!(e instanceof IndexUnavailable)) throw e;
          reason = e.message;
          status.textContent = reason + ' Đang chuyển sang chia sẻ chân đang chọn…';
          const latest = snapshot();
          await publishSelection(current, latest, true);
          current.lastSent = keyFor(latest.selection);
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
    send(); // if the selected pin changed during indexing, propagate it now
  }
  async function copySession(current: Link, reserved: ReturnType<typeof reserveSessionClipboard>) {
    check(current);
    reserved?.copy(current.token);
    let copied = await reserved?.written;
    if (!copied && live(current)) {
      try { await copyText(current.token); copied = true; } catch { /* manual button remains available */ }
    }
    if (live(current)) status.textContent = current.summary +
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
    cancelled = true;
    clearLink('Đã dừng gửi. Mã cũ có thể còn hiệu lực đến khi hết hạn nếu mất kết nối.', true);
  };
  pairBtn.onclick = async () => {
    if (connecting) return;
    const state = snapshot();
    if (!state.raw || !state.board) { status.textContent = 'Chọn file boardview trước khi kết nối MCP.'; return; }
    clearLink('Đang kết nối MCP…', true);
    const epoch = boardEpoch, reserved = reserveSessionClipboard();
    let current: Link | null = null;
    cancelled = false;
    stopBtn.hidden = false;
    connecting = pairBtn.disabled = true;
    try {
      const local = prepared;
      local?.start();
      const index = await (local?.result ?? noIndex);
      if (cancelled || epoch !== boardEpoch) return;
      if (!index.signature) throw new Error('Chưa tạo được dấu nhận diện của bo.');
      let reason = index.indexError ?? '';
      let mode: Mode = reason ? 'selection_only' : 'auto';
      let data: Pairing;
      try {
        data = await postJson('/bridge/session', { mode });
      } catch (e) {
        if (cancelled || epoch !== boardEpoch || mode !== 'auto' || !(e instanceof UnsupportedMode)) throw e;
        reason = e.message;
        mode = 'selection_only';
        data = await postJson('/bridge/session', { mode });
      }
      if (cancelled || epoch !== boardEpoch) return;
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
        published: false, ready: false, io: Promise.resolve(), lastSent: '', summary: '',
      };
      const expiresLink = current;
      current.expiryTimer = setTimeout(() => {
        if (link === expiresLink) clearLink('Mã phiên đã hết hạn. Bấm Kết nối MCP để lấy mã mới.');
      }, ttl);
      await synchronize(current, index, reason);
      await copySession(current, reserved);
    } catch (e) {
      if (cancelled || epoch !== boardEpoch || (current && !live(current))) return;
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
