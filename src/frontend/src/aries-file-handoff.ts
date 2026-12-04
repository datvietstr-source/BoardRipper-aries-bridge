/**
 * Receive one-time Boardview file from Aries MCP and open with BoardRipper's own parser.
 * Nonsecret data remain in the local browser, no Github storage.
 */
import { boardStore } from './store/board-store';

const RECEIVER = 'https://tro-ly-phan-cung-ai-mcp.onrender.com';
export function installAriesFileHandoff(): void {
  const fragment = window.location.hash;
  const m = fragment.match(/(?:^#|&)aries_import=([a-zA-Z0-9_-]{25,70})(?:&|$)/);
  if (!m) return;
  const ticket = m[1];
  history.replaceState(null, '', window.location.pathname + window.location.search);
  const run = async () => {
    try {
      const response = await fetch(`${RECEIVER}/bridge/boardview/${encodeURIComponent(ticket)}`, {
        cache: 'no-store', credentials: 'omit',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}: ticket không hợp lệ hoặc hết hạn`);
      const quoted = response.headers.get('X-Boardview-Filename') || 'boardview.tvw';
      const name = decodeURIComponent(quoted).replace(/[/\\]/g, '_');
      const blob = await response.blob();
      if (blob.size > 3 * 1024 * 1024) throw new Error('File vượt giới hạn an toàn');
      await boardStore.loadFile(new File([blob], name));
      const id = boardStore.activeTabId;
      // The native viewer receives its own file; do not infer electrical values.
      const { ensureBoardPanel } = await import('./store/dockview-api');
      if (id != null) ensureBoardPanel(id, name);
      boardStore.addToast(`Aries: đã mở ${name}`, 'info');
    } catch (err) {
      boardStore.addToast('Aries: không mở được Boardview: ' + String(err), 'error');
    }
  };
  void run();
}
