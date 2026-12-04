import type { BoardData } from './parsers/types';

const KEY = 'aries-measure-board-cache-v1';
export const MEASURE_SIG = /^[0-9a-f]{64}$/;

export interface BoardCacheIdentity {
  fileName: string;
  fileSize: number;
  fileLastModified: number;
  revisionIndex: number | null;
}

const pending = new WeakMap<BoardData, Promise<string | null>>();

/** The fingerprint binds the link to the parsed electrical board, not its file
 * name. The board contents never leave the viewer. */
export function measurementBoardFingerprint(board: BoardData): Promise<string | null> {
  const existing = pending.get(board);
  if (existing) return existing;
  const result = (async () => {
    try {
      if (!globalThis.crypto?.subtle || !board.parts.length) return null;
      const revision = board.revisions?.find(r => r.index === board.activeRevision);
      const parts = revision?.parts ?? board.parts;
      const input = JSON.stringify([
        'aries-measure-v1', board.format, board.formatVersion ?? '', revision?.index ?? null,
        (revision?.outline ?? board.outline).map(({ x, y }) => [x, y]),
        parts.map(part => [part.name, part.side, part.origin.x, part.origin.y,
          part.pins.map(pin => [pin.number, pin.name, pin.net, pin.side, pin.position.x, pin.position.y])]),
      ]);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
      return [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('');
    } catch { return null; }
  })();
  pending.set(board, result);
  return result;
}

function readEntries(): Array<{ signature: string; cache: BoardCacheIdentity }> {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(entries) ? entries.filter(entry =>
      entry && typeof entry.signature === 'string' && MEASURE_SIG.test(entry.signature) &&
      typeof entry.cache?.fileName === 'string' && Number.isSafeInteger(entry.cache.fileSize) &&
      entry.cache.fileSize > 0 && Number.isSafeInteger(entry.cache.fileLastModified) &&
      (entry.cache.revisionIndex === null || Number.isSafeInteger(entry.cache.revisionIndex)),
    ) : [];
  } catch { return []; }
}

export function rememberMeasurementBoard(signature: string, cache: BoardCacheIdentity): void {
  if (!MEASURE_SIG.test(signature) || !cache.fileName || !cache.fileSize) return;
  try {
    const entries = readEntries();
    // Store only pointers to files already cached by BoardRipper, never a second copy.
    if (entries[0]?.signature === signature && JSON.stringify(entries[0].cache) === JSON.stringify(cache)) return;
    const next = [{ signature, cache }, ...entries.filter(entry => entry.signature !== signature)].slice(0, 12);
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch { /* Storage may be disabled in a mobile webview. */ }
}

export function recallMeasurementBoard(signature: string): BoardCacheIdentity | undefined {
  return readEntries().find(entry => entry.signature === signature)?.cache;
}
