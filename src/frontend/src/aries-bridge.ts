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
      if (rows.length > MAX_INDEX_ROWS) throw new Error('Bo vượt giới hạn đồng bộ; em chưa gửi dữ liệu.');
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
  if (!part || !pin || !part.name || !pin.net) return null;
  const pinId = String(pin.number || pin.name || '').trim();
  if (!pinId) return null;
  return {
    component: part.name.trim(),
    pin: pinId,
    net: pin.net.trim(),
    side: bridgeSide(pin.side, board.primarySide),
    source: 'boardripper-lite-user-selection'
  };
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
  if (!response.ok) throw new Error(`Máy chủ báo HTTP ${response.status}.`);
  return JSON.parse(text);
}

// Calling write() on the click preserves the browser's user gesture while
// the receiver creates and synchronizes the session. No clipboard text is
// produced unless the board and its index have both been acknowledged.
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
  description.textContent = 'Bấm Kết nối MCP để chia sẻ tạm tên file, revision, dấu nhận diện bo, tên net và nhãn/mặt chân của bo đang mở. Không gửi file bo, tọa độ hay sơ đồ.';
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
  alwaysOnNote.textContent = 'Bridge luôn bật. Mã phiên tự sao chép khi đồng bộ xong. Chỉ dán vào cuộc chat Trợ lý Bo Mạch. Khi đổi bo hoặc revision, cần kết nối phiên mới.';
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
    token: string; expires: number; boardEpoch: number; signature: string | null;
    capabilities: Pairing; ready: boolean; io: Promise<void>; lastSent: string;
    summary: string; expiryTimer?: ReturnType<typeof setTimeout>;
  };
  let link: Link | null = null;
  let connecting = false;
  let boardEpoch = 0;
  let lastBoard: Snapshot | null = null;
  type Prepared = { rows: NetRow[]; signature: string | null; error?: string };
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
        try {
          const rows = compactNetRows(board!);
          if (!rows.length) throw new Error('Bo này không có net/chân hợp lệ để đồng bộ.');
          const signature = await measurementBoardFingerprint(raw!);
          if (!signature) throw new Error('Chưa tạo được dấu nhận diện của bo.');
          if (epoch !== boardEpoch) { finish(noIndex); return; }
          const nets = new Set(rows.map(row => row[0])).size;
          localReady.textContent = `Đã nhận ${nets} net / ${rows.length} chân trên máy.`;
          finish({ rows, signature });
        } catch (e) {
          const error = e instanceof Error ? e.message : 'Chưa đọc được net/chân.';
          if (epoch === boardEpoch) localReady.textContent = error;
          finish({ ...noIndex, error });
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
    if (revoke && old?.capabilities.board_context && Date.now() < old.expires) {
      // After pending writes, clear old context so an old code cannot resolve
      // the old board as the active board when the viewer changed tabs.
      void old.io.then(() => postJson('/bridge/selection', {
        session_token: old.token, board: null, selection: null,
      })).catch(() => {});
    }
    token.textContent = '';
    tokenCopyBtn.hidden = true;
    indexBtn.hidden = true;
    status.textContent = message;
  };
  const selectionPayload = (current: Link, state: Snapshot) => {
    const board = state.board && current.signature ? { ...state.board, fingerprint: current.signature } : state.board;
    return { session_token: current.token, selection: state.selection,
      ...(current.capabilities.board_context ? { board } : {}) };
  };
  // Serialize selections and coalesce queued clicks without recomputing or
  // resending the index. A new board is never uploaded under the old code.
  const send = (force = false) => {
    const current = link;
    if (!current?.ready || !live(current)) return;
    current.io = current.io.then(async () => {
      if (!live(current) || !current.ready) return;
      const state = snapshot(), key = keyFor(state.selection);
      if (!current.capabilities.board_context && !state.selection) return;
      if (!force && key === current.lastSent) return;
      current.lastSent = key;
      await postJson('/bridge/selection', selectionPayload(current, state));
    }).catch(() => {
      if (live(current)) status.textContent = 'Chưa gửi được chân đang chọn. Thử lại bằng nút Gửi chân đã chọn.';
    });
  };
  const show = () => {
    const state = snapshot();
    const { board, selection: record } = state;
    active.textContent = board ? `Bo đang mở: ${board.file_name} · ${board.revision ?? 'chưa xác minh revision'}` : 'Chưa mở boardview';
    selected.textContent = record ? `${record.component} · ${record.pin} · ${record.net} · ${record.side}` : 'Chưa chọn chân hợp lệ';
    const changed = !lastBoard || lastBoard.raw !== state.raw || lastBoard.tabId !== state.tabId || lastBoard.board?.id !== board?.id;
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
  async function synchronize(current: Link) {
    const work = current.io.then(async () => {
      check(current);
      const state = snapshot(), board = boardStore.board;
      if (!state.board || !state.raw || !board) throw new Error('Hãy mở file boardview trước.');
      const shouldIndex = current.capabilities.net_index === true && current.capabilities.board_context === true && current.capabilities.measurement_links === true;
      const local = prepared;
      local?.start();
      const index = shouldIndex ? await (local?.result ?? Promise.resolve(noIndex)) : noIndex;
      check(current);
      if (shouldIndex && (index.error || !index.signature)) throw new Error(index.error ?? 'Chưa có dữ liệu net/chân cho bo này.');
      if (current.capabilities.board_context && current.capabilities.measurement_links) {
        current.signature = index.signature ?? await measurementBoardFingerprint(state.raw);
        check(current);
        if (!current.signature) throw new Error('Chưa tạo được dấu nhận diện của bo.');
        const entry = boardStore.openBoardEntries().find(e => e.active);
        if (entry) rememberMeasurementBoard(current.signature, { ...entry, revisionIndex: state.raw.activeRevision ?? null });
      }
      const rows = shouldIndex ? index.rows : [];
      const payload = { session_token: current.token, board_fingerprint: current.signature, rows };
      if (shouldIndex && new TextEncoder().encode(JSON.stringify(payload)).byteLength > MAX_INDEX_BODY)
        throw new Error('Dữ liệu vượt dung lượng đồng bộ. Chưa gửi chỉ mục.');
      check(current);
      const sending = snapshot();
      if (current.capabilities.board_context || sending.selection)
        await postJson('/bridge/selection', selectionPayload(current, sending));
      check(current);
      current.lastSent = keyFor(sending.selection);
      if (shouldIndex) {
        const result = await postJson('/bridge/net-index', payload);
        check(current);
        if (!Number.isSafeInteger(result?.nets) || result.nets < 1 || !Number.isSafeInteger(result?.pins) || result.pins < 1)
          throw new Error('Máy chủ chưa xác nhận dữ liệu net/chân.');
        current.summary = `Đã đồng bộ ${result.nets} net / ${result.pins} chân.`;
      } else {
        current.summary = 'Máy chủ chỉ nhận chân đang chọn, chưa hỗ trợ đồng bộ tất cả net/chân.';
      }
      current.ready = true;
    });
    current.io = work.catch(() => {});
    await work;
    check(current);
    token.textContent = 'Mã phiên: ' + current.token;
    tokenCopyBtn.hidden = false;
    indexBtn.hidden = true;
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
  const syncFailed = (current: Link | null, error: unknown, epoch: number) => {
    if (epoch !== boardEpoch || (current && !live(current))) return;
    status.textContent = 'Chưa đồng bộ với MCP: ' +
      (error instanceof Error && error.name !== 'TypeError' ? error.message : 'Không kết nối được máy chủ.') +
      (current ? ' Bấm Đồng bộ net/chân để thử lại.' : ' Bấm Kết nối MCP để thử lại.');
    indexBtn.hidden = !current;
  };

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
  pairBtn.onclick = async () => {
    if (connecting) return;
    const state = snapshot();
    if (!state.raw || !state.board) { status.textContent = 'Chọn file boardview trước khi kết nối MCP.'; return; }
    clearLink('Đang kết nối và đồng bộ net/chân…', true);
    const epoch = boardEpoch, reserved = reserveSessionClipboard();
    let current: Link | null = null;
    connecting = pairBtn.disabled = true;
    try {
      const data = await postJson('/bridge/session', {}) as Pairing;
      if (epoch !== boardEpoch) return;
      if (typeof data.session_token !== 'string' || !/^[A-Za-z0-9_-]{20,256}$/.test(data.session_token)
          || !Number.isFinite(data.expires_seconds) || data.expires_seconds <= 0)
        throw new Error('Dữ liệu phiên không hợp lệ.');
      const ttl = Math.min(data.expires_seconds * 1000, SESSION_TTL_MS);
      current = link = {
        token: data.session_token, expires: Date.now() + ttl, boardEpoch: epoch,
        signature: null, capabilities: data, ready: false, io: Promise.resolve(), lastSent: '', summary: '',
      };
      const expiresLink = current;
      current.expiryTimer = setTimeout(() => {
        if (link === expiresLink) clearLink('Mã phiên đã hết hạn. Bấm Kết nối MCP để lấy mã mới.');
      }, ttl);
      await synchronize(current);
      await copySession(current, reserved);
    } catch (e) { syncFailed(current, e, epoch); }
    finally { reserved?.cancel(); connecting = pairBtn.disabled = false; }
  };
  indexBtn.onclick = async () => {
    const current = link;
    if (!current || !live(current) || connecting) return;
    const reserved = reserveSessionClipboard();
    connecting = pairBtn.disabled = indexBtn.disabled = true;
    status.textContent = 'Đang kết nối và đồng bộ net/chân…';
    try { await synchronize(current); await copySession(current, reserved); }
    catch (e) { syncFailed(current, e, current.boardEpoch); }
    finally { reserved?.cancel(); connecting = pairBtn.disabled = indexBtn.disabled = false; }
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
