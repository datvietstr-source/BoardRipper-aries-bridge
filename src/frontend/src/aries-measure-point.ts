/** Locate a verified pad in the active BoardRipper board. Local UI only. */
import type { Part, Pin } from './parsers/types';
import { boardStore } from './store/board-store';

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

const EMPTY = 'Mở đúng bo trước khi tìm điểm đo.';
const MESSAGES = {
  invalid: 'Nhập đúng ký hiệu linh kiện và nhãn chân. Điểm đo phải có tọa độ và mặt bo hợp lệ.',
  missing: 'Không tìm thấy đúng linh kiện/chân trên bo này.',
  ambiguous: 'Có nhiều linh kiện hoặc chân trùng tên. Không tự chọn điểm đo.',
  'wrong-net': 'Net thực tế khác net đã nhập. Không tô điểm đo.',
  hidden: 'Linh kiện đang bị ẩn. Hiện đúng vùng bo rồi thử lại.',
};

export function installAriesMeasurePoint(): void {
  if (document.getElementById('aries-measure-point')) return;
  const holder = document.createElement('div');
  holder.id = 'aries-measure-point';
  holder.style.cssText = 'position:fixed;right:12px;bottom:54px;z-index:2147482999;font:13px system-ui,sans-serif;color:white';
  const shadow = holder.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
    button,input {font:inherit;border:1px solid #6182a6;border-radius:8px;padding:7px;}
    button {color:white;background:#103960;cursor:pointer;}
    button:disabled {opacity:.55;cursor:default;}
    #open {display:block;margin-left:auto;}
    form {background:#09192d;border:1px solid #52779b;border-radius:10px;padding:12px;
          width:min(286px,calc(100vw - 48px));max-height:65vh;overflow:auto;}
    label {display:grid;gap:3px;margin:6px 0;}
    p {margin:6px 0;overflow-wrap:anywhere;}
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
  form.setAttribute('aria-label', 'Tìm và tô điểm đo');
  const boardName = document.createElement('p');
  form.append(boardName);
  function input(labelText: string, required: boolean, placeholder: string) {
    const label = document.createElement('label');
    label.textContent = labelText;
    const field = document.createElement('input');
    field.type = 'text';
    field.required = required;
    field.placeholder = placeholder;
    field.maxLength = 100;
    field.autocomplete = 'off';
    field.spellcheck = false;
    label.append(field);
    form.append(label);
    return field;
  }
  const component = input('Linh kiện', true, 'VD: U12');
  const pin = input('Chân', true, 'VD: D5');
  const net = input('Kiểm tra net (nếu biết)', false, 'VD: VCCGT');
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.textContent = 'Tô sáng chân';
  form.append(submit, status);
  shadow.append(style, open, form);
  document.body.append(holder);

  let scope = boardStore.activeTab?.id;
  let scopedBoard = boardStore.rawBoard;
  function updateBoard() {
    const active = boardStore.activeTab;
    const raw = boardStore.rawBoard;
    submit.disabled = !raw;
    const name = raw && active?.fileName ? 'Bo đang mở: ' + active.fileName : EMPTY;
    if (boardName.textContent !== name) boardName.textContent = name;
    if (active?.id !== scope || raw !== scopedBoard) {
      scope = active?.id;
      scopedBoard = raw;
      form.reset();
      status.textContent = raw ? 'Bo đã đổi. Nhập lại điểm đo nếu cần.' : EMPTY;
    }
  }
  function setOpen(isOpen: boolean) {
    form.hidden = !isOpen;
    open.setAttribute('aria-expanded', String(isOpen));
  }
  open.onclick = () => {
    setOpen(form.hidden);
    updateBoard();
    if (!form.hidden && scopedBoard) component.focus();
  };
  form.addEventListener('keydown', (event) => {
    // The viewer's document-level shortcuts would see the Shadow DOM host,
    // not the input. Keep typing here from changing the board behind the form.
    event.stopPropagation();
    if (event.key !== 'Escape') return;
    setOpen(false);
    open.focus();
  });
  form.onsubmit = (event) => {
    event.preventDefault();
    if (!scopedBoard || scope == null || boardStore.rawBoard !== scopedBoard ||
        boardStore.activeTab?.id !== scope) {
      updateBoard();
      return;
    }
    const board = boardStore.board;
    if (!board) return;
    const match = resolveMeasurePoint(board.parts, component.value, pin.value, net.value);
    if (match.kind !== 'ok') {
      status.textContent = MESSAGES[match.kind];
      return;
    }
    const target = match.pin;
    const isTop = target.side === 'top';
    // Use raw renderer-side flags: selectTop/selectBottom interpret primarySide.
    boardStore.setSideVisibility(scope, isTop, !isTop);
    boardStore.selectPin(match.partIndex, match.pinIndex, { cause: 'search' });
    boardStore.focusPoint(target.position);
    const display = `${match.component} · chân ${match.label} · ${target.net || 'không có net'} · ${isTop ? 'TOP' : 'BOTTOM'}`;
    status.textContent = display;
    setOpen(false);
    open.focus();
    boardStore.addToast('Điểm đo: ' + display, 'info', undefined, 5000);
  };
  boardStore.subscribe(updateBoard);
  updateBoard();
}
