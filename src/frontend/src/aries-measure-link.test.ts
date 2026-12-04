import { describe, expect, it, vi } from 'vitest';
vi.mock('./store/board-store', () => ({ boardStore: {} }));
vi.mock('./store/dockview-api', () => ({}));
vi.mock('./store/session-store', () => ({ readSession: () => null }));
import { identifyMeasurementTarget, parseMeasurementLink } from './aries-measure-link';
import { measurementBoardFingerprint } from './aries-board-identity';
import type { BoardData, Part, Pin } from './parsers/types';

const sig = 'a'.repeat(64);
const base = `#aries_measure=1&board_sig=${sig}&board_file=Bo%20A%26B.tvw`;
const view = (net = 'PCH_PWROK') => parseMeasurementLink(base + '&net=' + net)!;
const getPin = (net: string, number = '1'): Pin => ({
  number, name: number, net, side: 'top', position: {x:100,y:200}, radius: 9,
});
const getPart = (name: string, pins: Pin[]) => ({
  name, pins, origin: {x:100,y:200}, side:'top', type:'smd',
  bounds:{minX:90,minY:190,maxX:110,maxY:210},
} satisfies Part);
const board = (parts: Part[]): BoardData => ({
  format: 'TVW', outline: [{x:0,y:0},{x:10,y:10}], parts, nails: [],
  bounds: {minX:0,minY:0,maxX:110,maxY:210},
  nets: new Map([['PCH_PWROK',{name:'PCH_PWROK',pinIndices:parts.map((_,partIndex)=>({partIndex,pinIndex:0}))}]]),
});
const R1 = getPart('R1',[getPin('PCH_PWROK','D5')]);
const TP1 = getPart('TP1',[getPin('PCH_PWROK')]);

describe('measurement link', () => {
  it('decodes a scoped link and rejects duplicate fields, missing signature/selector and half a point', () => {
    expect(view()).toEqual({signature:sig,fileName:'Bo A&B.tvw',net:'PCH_PWROK',ref:'',pin:''});
    for(const hash of [base,base+'&ref=U1',base+'&net=A&net=B',base+'&net=A%0A',
      '#aries_measure=1&net=PCH_PWROK',base+'&net=A&extra=x']) expect(parseMeasurementLink(hash)).toBeNull();
  });
  it('lets a unique explicitly named test pad take focus, but multiple pads fall back to the net', () => {
    expect(identifyMeasurementTarget(board([R1,TP1]),view())).toMatchObject({kind:'point',point:{component:'TP1'}});
    expect(identifyMeasurementTarget(board([R1,TP1,{...TP1,name:'TP2'}]),view())).toEqual({kind:'net',net:'PCH_PWROK',count:3});
    expect(identifyMeasurementTarget(board([R1]), view())).toMatchObject({kind:'net'});
  });
  it('anchors net-only links to verified two-lead resistor pads, not a chipset ball', () => {
    const pad = {minX:90,minY:190,maxX:110,maxY:210};
    const nr149 = getPart('NR149',[{...getPin('PCH_PWROK','2'),padBounds:pad},getPin('VCC','1')]);
    const nr150 = getPart('NR150',[{...getPin('PCH_PWROK','1'),padBounds:pad},getPin('GND','2')]);
    const pch = getPart('PCH',[{...getPin('PCH_PWROK','1174'),padBounds:pad},getPin('VCC','1')]);
    expect(identifyMeasurementTarget(board([pch,nr150,nr149]),view())).toMatchObject(
      {kind:'point',point:{component:'NR149',label:'2',pin:{net:'PCH_PWROK'}}});
    const shorted = getPart('R12',[{...getPin('PCH_PWROK','1'),padBounds:pad},getPin('PCH_PWROK','2')]);
    expect(identifyMeasurementTarget(board([pch,shorted]),view())).toMatchObject({kind:'net'});
  });
  it('does not alias a target or choose the other leg of a resistor', () => {
    const b=board([R1]);
    expect(identifyMeasurementTarget(b,view('PCH_PWR'))).toEqual({kind:'missing-net'});
    expect(identifyMeasurementTarget(b,{...view(),ref:'R1',pin:'5'})).toEqual({kind:'missing-point'});
    expect(identifyMeasurementTarget(b,{...view(),ref:'R1',pin:'D5'})).toMatchObject({kind:'point',point:{label:'D5'}});
  });
  it('hashes the electrical identity, not the filename or JS object identity', async () => {
    const a=await measurementBoardFingerprint(board([R1]));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await measurementBoardFingerprint(board([structuredClone(R1)]))).toEqual(a);
    expect(await measurementBoardFingerprint(board([getPart('R1',[getPin('GND','D5')])]))).not.toEqual(a);
  });
});
