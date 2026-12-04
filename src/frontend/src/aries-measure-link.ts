import { MEASURE_SIG, measurementBoardFingerprint, recallMeasurementBoard } from './aries-board-identity';
import { resolveMeasurePoint } from './aries-measure-point';
import { boardStore } from './store/board-store';
import { boardPanelId, ensureBoardPanel, getDockviewApi } from './store/dockview-api';
import type { BoardData } from './parsers/types';
import { readSession } from './store/session-store';

export interface MeasurementLink {
  signature: string;
  fileName: string;
  net: string;
  ref: string;
  pin: string;
}

function field(value: string, limit: number): boolean {
  if (value.length > limit) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

export function parseMeasurementLink(hash: string): MeasurementLink | null {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  if (p.get('aries_measure') !== '1') return null;
  const names = ['aries_measure','board_sig','board_file','net','ref','pin'];
  if ([...p.keys()].some(k => !names.includes(k)) || names.some(k => p.getAll(k).length > 1)) return null;
  const signature = p.get('board_sig') ?? '';
  const fileName = p.get('board_file') ?? '';
  const net = p.get('net') ?? '';
  const ref = p.get('ref') ?? '';
  const pin = p.get('pin') ?? '';
  if (!MEASURE_SIG.test(signature) || !fileName.trim() || !field(fileName, 240) ||
      ![net, ref, pin].every(v => v === v.trim() && field(v, 100)) || !!ref !== !!pin ||
      !(net || ref)) return null;
  return { signature, fileName, net, ref, pin };
}

export function exactMeasureNet(names: Iterable<string>, requested: string): string | undefined {
  const keys = [...names];
  if (keys.includes(requested)) return requested;
  const matches = keys.filter(k => k.toUpperCase() === requested.toUpperCase());
  return matches.length === 1 ? matches[0] : undefined;
}

export function identifyMeasurementTarget(board: Pick<BoardData, 'parts' | 'nets'>, link: MeasurementLink) {
  const net = link.net ? exactMeasureNet(board.nets.keys(), link.net) : undefined;
  if (link.net && !net) return { kind: 'missing-net' } as const;
  if (link.ref) {
    const point = resolveMeasurePoint(board.parts, link.ref, link.pin, net);
    return point.kind === 'ok' ? { kind: 'point', point } as const : { kind: 'missing-point' } as const;
  }
  if (!net) return { kind: 'missing-net' } as const;
  const hit = board.nets.get(net);
  const pins = (hit?.pinIndices ?? []).flatMap(({partIndex, pinIndex}) => {
    const part = board.parts[partIndex];
    const pin = part?.pins[pinIndex];
    return part && !part.hidden && pin?.net === net && Number.isFinite(pin.position.x)
      && Number.isFinite(pin.position.y) ? [{ part, pin }] : [];
  });
  if (!pins.length) return { kind: 'missing-net' } as const;
  const testPads = pins.filter(({part}) => /^(?:TP|TESTPOINT)[_.-]?\d+[A-Z]?$/.test(part.name.trim().toUpperCase()));
  if (testPads.length === 1) {
    const { part, pin } = testPads[0];
    const point = resolveMeasurePoint(board.parts, part.name, pin.number.trim() || pin.name.trim(), net);
    if (point.kind === 'ok') return { kind: 'point', point } as const;
  }
  if (testPads.length === 0) {
    // Choose only verified, addressable pads on two-lead resistors. Never
    // substitute an IC ball, the opposite leg, or a component on another net.
    const resistorPads = pins.flatMap(({ part, pin }) => {
      if (!/^(?:R|NR|PR)[_.-]?\d+[A-Z]?$/.test(part.name.trim().toUpperCase()) ||
          part.pins.length !== 2 || (part.type !== 'smd' && part.type !== 'throughhole') ||
          part.pins.filter(p => p.net === net).length !== 1) return [];
      const pad = pin.padBounds;
      const area = pad ? (pad.maxX-pad.minX)*(pad.maxY-pad.minY) : 0;
      if (!Number.isFinite(area) || area <= 0) return [];
      const point = resolveMeasurePoint(board.parts, part.name, pin.number.trim() || pin.name.trim(), net);
      return point.kind === 'ok' ? [{ point, area }] : [];
    }).sort((a,b) => b.area - a.area || a.point.component.localeCompare(b.point.component, 'en', { numeric: true }));
    if (resistorPads.length) return { kind: 'point', point: resistorPads[0].point } as const;
  }
  // If no exposed pad is sufficiently identified, display only the verified net.
  return { kind: 'net', net, count: pins.length } as const;
}

export function installAriesMeasureLink(): void {
  let request: MeasurementLink | null = null;
  let lastHash = '';
  let cacheTried = false;
  let busy = false;
  let rerun = false;
  let warning = '';
  let attempts = 0;
  let pendingPanel: HTMLDivElement | null = null;

  function hidePending() {
    pendingPanel?.remove();
    pendingPanel = null;
  }

  function showPending(target: MeasurementLink) {
    if (pendingPanel) return;
    const box = document.createElement('div');
    box.id = 'aries-measure-pending';
    box.style.cssText = 'position:fixed;top:56px;left:12px;right:12px;margin:auto;max-width:520px;z-index:2147482998;padding:12px;background:#09192d;color:white;border:1px solid #52779b;border-radius:10px;font:14px system-ui';
    const label = document.createElement('p');
    label.setAttribute('role','status');
    label.style.cssText = 'margin:0 0 8px;overflow-wrap:anywhere';
    label.textContent = `Link đang chờ bo “${target.fileName}”. Chọn đúng file ngay ở đây; BoardRipper sẽ tự tô sau khi xác minh.`;
    const input = document.createElement('input');
    input.type = 'file';
    input.hidden = true;
    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = 'Chọn file bo';
    open.onclick = () => input.click();
    const stop = document.createElement('button');
    stop.type = 'button';
    stop.textContent = 'Bỏ yêu cầu';
    stop.style.marginLeft = '8px';
    stop.onclick = () => { request = null; hidePending(); };
    input.onchange = async () => {
      const selected = input.files?.[0];
      input.value = '';
      if (!selected) return;
      open.disabled = true;
      try { await boardStore.loadFile(selected); await run(); }
      finally { open.disabled = false; }
    };
    box.append(label,input,open,stop);
    document.body.append(box);
    pendingPanel = box;
  }

  function notifyOnce(text: string, type: 'info' | 'error') {
    if (warning === text) return;
    warning = text;
    boardStore.addToast(text, type, undefined, 8500);
  }

  function readInput() {
    if (lastHash === location.hash) return;
    lastHash = location.hash;
    hidePending();
    request = parseMeasurementLink(lastHash);
    cacheTried = false;
    attempts = 0;
    warning = '';
    if (!request && new URLSearchParams(lastHash.slice(1)).has('aries_measure')) {
      notifyOnce('Liên kết điểm đo không hợp lệ. Hãy lấy liên kết mới từ plugin.', 'error');
    }
  }

  async function run() {
    if (busy) { rerun = true; return; }
    readInput();
    const target = request;
    if (!target) return;
    busy = true;
    try {
      let tabs = boardStore.tabs.filter(t => t.board);
      if (!tabs.some(t => t.fileName === target.fileName) && !cacheTried) {
        cacheTried = true;
        const prior = readSession()?.entries.filter(e => e.kind === 'board' && e.fileName === target.fileName);
        const cached = recallMeasurementBoard(target.signature) ??
          (prior?.length === 1 ? { ...prior[0], revisionIndex: null } : undefined);
        if (cached?.fileSize) {
          // Session cache is optional. Never upload an unopened file.
          await boardStore.loadFromCache(cached.fileName, cached.fileSize, cached.fileLastModified);
          if (target !== request || location.hash !== lastHash) return;
          const restored = boardStore.tabs.find(t => t.fileName === cached.fileName && t.board);
          if (restored && cached.revisionIndex !== null &&
              restored.board?.activeRevision !== cached.revisionIndex) {
            boardStore.switchTab(restored.id);
            boardStore.setActiveRevision(cached.revisionIndex);
          }
          tabs = boardStore.tabs.filter(t => t.board);
        }
      }
      // Identical electrical data may have a different filename after Android
      // downloads or renames it. A name is a cache hint, never a security check.
      tabs.sort((a,b) => Number(b.fileName === target.fileName) - Number(a.fileName === target.fileName));
      for (const tab of tabs) {
        const raw = tab.board;
        if (!raw || await measurementBoardFingerprint(raw) !== target.signature) continue;
        if (target !== request || location.hash !== lastHash) return;
        if (!boardStore.tabs.some(t => t.id === tab.id && t.board === raw)) { rerun = true; return; }
        if (!getDockviewApi()) {
          if (attempts++ < 75) window.setTimeout(run, 200);
          else notifyOnce('Trình xem chưa sẵn sàng. Mở lại liên kết để thử tô đúng điểm.', 'info');
          return;
        }
        // Set request to null before store notifications from highlighting. Keep the
        // fragment intact in browser history, but run only once per opened link.
        request = null;
        hidePending();
        boardStore.switchTab(tab.id);
        ensureBoardPanel(tab.id, tab.fileName);
        getDockviewApi()?.getPanel(boardPanelId(tab.id))?.api.setActive();
        const board = boardStore.board;
        if (!board || boardStore.rawBoard !== raw) return;
        const found = identifyMeasurementTarget(board, target);
        if (found.kind === 'point') {
          const {point} = found;
          const top = point.pin.side === 'top';
          boardStore.setSideVisibility(tab.id, top, !top);
          boardStore.selectPin(point.partIndex, point.pinIndex, {cause:'search'});
          boardStore.focusPoint(point.pin.position);
          notifyOnce(`Điểm đo: ${point.component} · chân ${point.label} · ${point.pin.net || 'không có net'} · ${top ? 'TOP' : 'BOTTOM'}`, 'info');
        } else if (found.kind === 'net') {
          boardStore.setSideVisibility(tab.id, true, true);
          boardStore.focusNet(found.net, {cause:'search'});
          notifyOnce(`Đã tô net ${found.net} (${found.count} chân). Chưa chọn một điểm đo riêng.`, 'info');
        } else {
          notifyOnce(found.kind === 'missing-net'
            ? 'Không tìm thấy net có chân hiển thị trên bo này.'
            : 'Không xác minh được đúng linh kiện, chân và net trên bo này. Chưa tô điểm đo.', 'error');
        }
        return;
      }
      if (target === request && location.hash === lastHash) {
        showPending(target);
        if (tabs.length) notifyOnce('Bo đang mở chưa trùng dữ liệu trong link; chưa tô điểm đo.', 'info');
      }
    } catch {
      if (target === request) showPending(target);
      notifyOnce('Không khôi phục được bo. Chọn đúng file để BoardRipper tiếp tục; chưa tô điểm đo.', 'error');
    } finally {
      busy = false;
      if (rerun) { rerun = false; window.setTimeout(run, 0); }
    }
  }
  // Store notifies for every renderer action. Only board identities or a new
  // URL can make a waiting link eligible; toasts themselves must not loop.
  let lastBoards: (BoardData | null)[] = [];
  boardStore.subscribe(() => {
    if (!request) return;
    const boards = boardStore.tabs.map(tab => tab.board);
    if (boards.length === lastBoards.length && boards.every((b,i)=>b===lastBoards[i])) return;
    lastBoards = boards;
    void run();
  });
  window.addEventListener('hashchange', () => { readInput(); void run(); });
  window.setTimeout(run, 0);
}
