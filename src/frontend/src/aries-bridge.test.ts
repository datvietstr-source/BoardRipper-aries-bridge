import { describe, expect, it, vi } from 'vitest';
import { compactNetRows, getSelected } from './aries-bridge';
import type { BoardData, Pin } from './parsers/types';

const store = vi.hoisted(() => ({
  board: null as BoardData | null,
  selection: { partIndex: 0, pinIndex: 0 },
}));
vi.mock('./store/board-store', () => ({ boardStore: store }));

function makeBoard(primarySide: BoardData['primarySide'], side: Pin['side']): BoardData {
  const bounds = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
  const position = { x: 5, y: 5 };
  return {
    format: 'BRD', primarySide, bounds, outline: [], nails: [],
    parts: [{
      name: 'J1', side: 'both', type: 'throughhole', origin: position, bounds,
      pins: [{ name: '', number: '1', net: 'GND', side, position, radius: 1 }],
    }],
    nets: new Map([['GND', { name: 'GND', pinIndices: [{ partIndex: 0, pinIndex: 0 }] }]]),
  };
}

describe('Aries bridge pin sides', () => {
  it.each([
    [undefined, 'top', 'TOP'],
    [undefined, 'bottom', 'BOTTOM'],
    ['top', 'top', 'TOP'],
    ['top', 'bottom', 'BOTTOM'],
    ['bottom', 'top', 'BOTTOM'],
    ['bottom', 'bottom', 'TOP'],
  ] as const)('primarySide=%s, pin=%s reports %s in both paths', (primarySide, side, expected) => {
    const board = makeBoard(primarySide, side);
    store.board = board;
    expect(compactNetRows(board).map(row => row[3])).toEqual([expected]);
    expect(getSelected()?.side).toBe(expected);
  });

  it('excludes an invalid side from the index and keeps the selection UNKNOWN', () => {
    const board = makeBoard('bottom', 'bottom');
    Object.assign(board.parts[0].pins[0], { side: 'invalid' });
    store.board = board;
    expect(compactNetRows(board)).toEqual([]);
    expect(getSelected()?.side).toBe('UNKNOWN');
  });
});
