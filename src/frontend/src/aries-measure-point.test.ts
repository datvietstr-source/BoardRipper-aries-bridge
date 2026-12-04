import { describe, expect, it, vi } from 'vitest';
vi.mock('./store/board-store', () => ({ boardStore: {} }));
import { resolveMeasurePoint } from './aries-measure-point';

const d5 = { number: 'D5', name: 'VCCGT', net: 'VCCGT', side: 'bottom' as const, position: { x: 10, y: 20 } };
const a1 = { number: '', name: 'A1', net: 'GND', side: 'top' as const, position: { x: 20, y: 10 } };
const parts = [{ name: 'U12', pins: [d5, a1] }, { name: 'U123', pins: [d5] }];

describe('resolveMeasurePoint', () => {
  it('uses the selected pin in the exact component, preserving TOP and BOTTOM', () => {
    expect(resolveMeasurePoint(parts, ' u12 ', 'D5', 'VCCGT')).toMatchObject(
      { kind: 'ok', partIndex: 0, pinIndex: 0, label: 'D5', pin: { side: 'bottom' } },
    );
    expect(resolveMeasurePoint(parts, 'U12', 'A1')).toMatchObject(
      { kind: 'ok', partIndex: 0, pinIndex: 1, label: 'A1', pin: { side: 'top' } },
    );
  });
  it('never matches captions, substrings, or numeric aliases', () => {
    for (const [part, label] of [['U1', 'D5'], ['U12', '5'], ['U12', 'VCCGT'], ['U12', 'd5']]) {
      expect(resolveMeasurePoint(parts, part, label)).toEqual({ kind: 'missing' });
    }
  });
  it('refuses an incorrect net, invalid point or hidden part', () => {
    expect(resolveMeasurePoint(parts, 'U12', 'D5', 'GND')).toEqual({ kind: 'wrong-net' });
    expect(resolveMeasurePoint([{ ...parts[0], hidden: true }], 'U12', 'D5')).toEqual({ kind: 'hidden' });
    expect(resolveMeasurePoint([{ name: 'U12', pins: [{ ...d5, position: { x: NaN, y: 0 } }] }], 'U12', 'D5')).toEqual({ kind: 'invalid' });
  });
  it('refuses ambiguous refdes or pin labels', () => {
    expect(resolveMeasurePoint([parts[0], { ...parts[0], name: 'u12' }], 'U12', 'D5')).toEqual({ kind: 'ambiguous' });
    expect(resolveMeasurePoint([{ name: 'U12', pins: [d5, { ...d5, net: 'GND' }] }], 'U12', 'D5', 'VCCGT')).toEqual({ kind: 'ambiguous' });
  });
});
