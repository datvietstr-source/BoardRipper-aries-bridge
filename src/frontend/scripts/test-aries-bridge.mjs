// Node 24+ · node --test scripts/test-aries-bridge.mjs
// Exercise the real bridge, UTF-8 serializer and fingerprint without a live receiver.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === './aries-board-identity') return next(id + '.ts', context);
    if (id === './store/board-store' || id === './clipboard') {
      const source = 'export const boardStore = {}; export const copyText = async text => globalThis.copies.push(text)';
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    }
    return next(id, context);
  },
});
const { boardStore: store } = await import('./store/board-store');
const { installAriesBridge, compactNetRows } = await import('../src/aries-bridge.ts');
hooks.deregister();

const token = 't'.repeat(43);
const connect = 'Kết nối MCP';
function board(count = 2, net = 'ĐIỆN') {
  const pins = Array.from({ length: count }, (_, i) => ({
    name: '', number: String(i + 1), net, side: 'top', position: { x: i, y: 2 },
  }));
  return {
    format: 'TVW', primarySide: 'bottom', outline: [], activeRevision: 1,
    revisions: [{ index: 1, label: 'rev A' }],
    parts: [{ name: 'U2', side: 'top', origin: { x: 1, y: 2 }, pins }],
    nets: new Map([[net, { pinIndices: pins.map((_, pinIndex) => ({ partIndex: 0, pinIndex })) }]]),
  };
}

function setup(t, raw, options = {}) {
  const calls = [], elements = [];
  const node = () => ({ style: {}, setAttribute() {}, appendChild() {}, attachShadow: node });
  globalThis.document = {
    body: node(), getElementById() { return null; },
    createElement() { const el = node(); elements.push(el); return el; },
  };
  globalThis.copies = [];
  globalThis.requestIdleCallback = fn => fn();
  Object.assign(store, {
    activeTab: { id: 1, fileName: 'A.tvw' }, activeTabId: 1, board: raw, rawBoard: raw,
    selection: {}, subscribe(fn) { this.notify = fn; }, openBoardEntries: () => [],
  });
  let expire, mode, retries = 0;
  let clock = Date.now();
  const timers = new Map();
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    if (ms === 600000) expire = fn;
    else timers.set(fn, ms);
    return fn;
  });
  t.mock.method(globalThis, 'clearTimeout', fn => timers.delete(fn));
  const advance = async () => {
    const [fn, ms] = timers.entries().next().value;
    timers.delete(fn);
    clock += ms;
    fn();
    await tick();
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname, body = JSON.parse(init.body);
    calls.push({ path, body });
    const forced = options.intercept?.(path, body, calls.length, new URL(url).search);
    if (forced) return forced;
    if (path === '/bridge/session') {
      if (options.holdSession) await options.holdSession;
      if (options.oldServer && body.mode === 'auto')
        return Response.json({ code: 'INVALID_SESSION_MODE' }, { status: 400 });
      mode = body.mode;
      return Response.json({ status: 'OK', session_token: token, expires_seconds: 600,
        board_context: true, measurement_links: true, net_index: mode === 'auto', net_index_chunks: true, mode });
    }
    if (path === '/bridge/net-index') {
      if (options.holdIndex) await options.holdIndex;
      if (options.capacity) return Response.json({ code: 'NET_INDEX_CAPACITY' }, { status: 429 });
      if (options.rejectBoard) return Response.json({ code: 'BOARD_CHANGED_OR_NOT_SYNCED' }, { status: 409 });
      if (body.offset && retries++ < (options.failures ?? 0)) throw new TypeError('network');
      const pins = (body.offset ?? 0) + body.rows.length;
      return Response.json({ status: 'OK', nets: 1, pins, complete: !body.total || pins === body.total,
        board_fingerprint: body.board_fingerprint });
    }
    assert.equal(path, '/bridge/selection');
    if (body.board && options.hold) await options.hold;
    if (body.mode && !options.badFallback) mode = body.mode;
    return Response.json({ status: 'OK', received: true, mode, net_index_ready: false,
      board_fingerprint: options.badAck ? 'b'.repeat(64) : body.board?.fingerprint });
  });
  const find = key => elements.find(el => el.id === key || el.textContent === key);
  const click = key => find(key).onclick();
  const select = async pinIndex => {
    store.selection = pinIndex == null ? {} : { partIndex: 0, pinIndex };
    store.notify();
    await tick();
  };
  installAriesBridge();
  click('open');
  return { calls, find, click, select, timers, advance, expire: () => expire() };
}

test('50,000 rows: one click, complete ordered packets, then only live selection', async t => {
  const raw = board(50000, 'V');
  const { calls, click, find, select } = setup(t, raw);
  await select(0);
  assert.deepEqual(calls, []);
  assert.deepEqual(copies, []);
  assert.equal(find('Kết nối MCP · toàn bo'), undefined);
  assert.equal(find('Kết nối MCP · chỉ chân đang chọn'), undefined);
  await click(connect);
  assert.deepEqual(calls[0].body, { mode: 'auto' });
  const packets = calls.filter(c => c.body.rows).map(c => c.body);
  assert.deepEqual(packets.map(p => p.offset), [0, 14000, 28000, 42000]);
  assert.ok(packets.every(p => p.total === 50000 && p.rows.length <= 14000 &&
    Buffer.byteLength(JSON.stringify(p)) <= 768 * 1024 && p.session_token === token &&
    p.board_fingerprint === calls[1].body.board.fingerprint));
  assert.deepEqual(packets.flatMap(p => p.rows), compactNetRows(raw));
  const sent = calls[1].body;
  assert.deepEqual(Object.keys(sent).sort(), ['board', 'selection', 'session_token']);
  assert.match(sent.board.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(sent.board, { id: '1:1', file_name: 'A.tvw', revision: 'rev A', fingerprint: sent.board.fingerprint });
  assert.deepEqual(sent.selection, { component: 'U2', pin: '1', net: 'V', side: 'BOTTOM',
    source: 'boardripper-lite-user-selection' });
  assert.deepEqual(copies, [token]);
  assert.match(find('state').textContent, /100%.*50000 chân/);
  assert.equal(find('Đồng bộ net/chân'), undefined);
  await select(1);
  assert.equal(calls.at(-1).body.selection.pin, '2');
  await select(null);
  assert.equal(calls.at(-1).body.selection, null);
  click('Ngừng chia sẻ');
  await select(0);
  assert.equal(calls.at(-1).body.board, null);
  assert.equal(find('token').textContent, '');
  assert.equal(calls.filter(c => c.body.rows).length, 4);
});

test('14,000 rows still sync once; subsequent changes only send selection', async t => {
  const { calls, click, select } = setup(t, board(14000, 'V'));
  await click(connect);
  assert.equal(calls[2].body.rows.length, 14000);
  assert.equal(calls[2].body.board_fingerprint, calls[1].body.board.fingerprint);
  assert.deepEqual(copies, [token]);
  await select(1);
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1).path, '/bridge/selection');
});

for (const extra of [0, 1]) test('UTF-8 envelope at 768 KiB + ' + extra, async t => {
  const raw = board(10000, 'Điện');
  const envelope = () => JSON.stringify({ session_token: token, board_fingerprint: 'f'.repeat(64),
    rows: compactNetRows(raw) });
  const target = 768 * 1024 + extra;
  let remaining = target - Buffer.byteLength(envelope());
  for (const pin of raw.parts[0].pins) {
    const add = Math.min(remaining, 80);
    pin.number += 'a'.repeat(add);
    remaining -= add;
  }
  assert.equal(Buffer.byteLength(envelope()), target);
  assert.ok(envelope().length < 768 * 1024);
  const { calls, click } = setup(t, raw);
  await click(connect);
  const packets = calls.filter(c => c.body.rows).map(c => c.body);
  assert.equal(packets.length, extra ? 2 : 1);
  assert.ok(packets.every(p => Buffer.byteLength(JSON.stringify(p)) <= 768 * 1024));
  assert.deepEqual(packets.flatMap(p => p.rows), compactNetRows(raw));
  assert.deepEqual(copies, [token]);
});

test('capacity triggers an acknowledged one-way downgrade on the same session', async t => {
  const { calls, click, find, select } = setup(t, board(), { capacity: true });
  await select(0);
  await click(connect);
  assert.match(find('state').textContent, /đã đủ/);
  assert.match(find('scope').textContent, /Không tra cứu toàn bo/);
  assert.equal(calls.at(-1).body.mode, 'selection_only');
  assert.equal(calls.at(-1).body.selection.pin, '1');
  assert.deepEqual(copies, [token]);
  await select(1);
  assert.equal(calls.at(-1).body.selection.pin, '2');
  assert.equal(calls.filter(c => c.body.rows).length, 1);
});

for (const failures of [1, 2]) test('retry only lost packet, failures=' + failures, async t => {
  const { calls, click, find } = setup(t, board(14001, 'V'), { failures });
  await click(connect);
  const packets = calls.filter(c => c.body.rows);
  assert.deepEqual(packets.map(c => c.body.offset), [0, 14000, 14000]);
  assert.deepEqual(packets[1], packets[2]);
  assert.equal(calls.at(-1).body.mode === 'selection_only', failures === 2);
  assert.equal(find('state').textContent.includes('100%'), failures === 1);
  assert.deepEqual(copies, [token]);
});

test('local row limit goes straight to limited mode', async t => {
  const { calls, click, find } = setup(t, board(100001, 'V'));
  await click(connect);
  assert.equal(calls[0].body.mode, 'selection_only');
  assert.equal(calls.length, 2);
  assert.match(find('state').textContent, /100\.000/);
  assert.deepEqual(copies, [token]);
});

test('old receiver can still acknowledge a limited session', async t => {
  const { calls, click } = setup(t, board(), { oldServer: true });
  await click(connect);
  assert.deepEqual(calls.map(c => c.body.mode), ['auto', 'selection_only', undefined]);
  assert.deepEqual(copies, [token]);
});

test('stop while uploading blocks subsequent packets, fallback and clipboard', async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { calls, click, find } = setup(t, board(14001, 'V'), { holdIndex: promise });
  const pending = click(connect);
  for (let i = 0; i < 10000 && calls.length < 3; i++) await tick();
  assert.match(find('state').textContent, /gói 1\/2/);
  assert.deepEqual(copies, []);
  click('Ngừng chia sẻ');
  resolve();
  await pending;
  await tick();
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1).body.board, null);
  assert.deepEqual(copies, []);
});

test('missing identity blocks both modes before any request', async t => {
  const { calls, click } = setup(t, board(), {});
  // A fresh raw reference invalidates the already scheduled fingerprint.
  store.rawBoard = store.board = { ...board(), parts: [] };
  store.notify();
  await click(connect);
  assert.deepEqual(calls, []);
  assert.deepEqual(copies, []);
});

for (const fault of ['rejectBoard', 'badAck', 'badFallback']) test('fail closed on ' + fault, async t => {
  const { calls, click, find } = setup(t, board(), { [fault]: true, capacity: fault === 'badFallback' });
  await click(connect);
  assert.equal(find('token').textContent, '');
  assert.deepEqual(copies, []);
  assert.equal(calls.filter(c => c.body.mode === 'selection_only').length, fault === 'badFallback' ? 1 : 0);
});

test('revision changes during publish: no stale code, revoke without sending new board', async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { calls, click, find } = setup(t, board(), { hold: promise });
  const connecting = click(connect);
  for (let i = 0; i < 1000 && calls.length < 2; i++) await tick();
  assert.equal(calls.length, 2);
  assert.deepEqual(copies, []);
  store.rawBoard = store.board = { ...board(), activeRevision: 2, revisions: [{ index: 2, label: 'rev B' }] };
  store.notify();
  resolve();
  await connecting;
  await tick();
  assert.equal(find('token').textContent, '');
  assert.deepEqual(copies, []);
  assert.equal(calls.at(-1).body.board, null);
  assert.equal(calls.filter(c => c.body.board).length, 1);
});

test('expiry clears the token and stops automatic sends', async t => {
  const { calls, click, find, expire, select } = setup(t, board());
  await click(connect);
  expire();
  await select(1);
  assert.equal(calls.length, 3);
  assert.equal(find('token').textContent, '');
  assert.match(find('state').textContent, /hết hạn/);
});

test('empty index still supports explicit resends and stays local before pairing', async t => {
  const raw = board();
  raw.nets.clear();
  const { calls, click, select, find } = setup(t, raw);
  await select(0);
  click('Gửi chân đã chọn');
  assert.deepEqual(calls, []);
  await click(connect);
  click('Gửi chân đã chọn');
  await tick();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].body, calls[1].body);
  assert.equal(calls[2].body.selection.net, 'ĐIỆN');
  assert.match(find('scope').textContent, /Không tra cứu toàn bo/);
});

test('same filename on a new tab requires fresh consent', async t => {
  const { calls, click, find, select } = setup(t, board());
  await click(connect);
  store.activeTabId = 2;
  store.activeTab = { id: 2, fileName: 'A.tvw' };
  store.notify();
  await select(1);
  assert.equal(find('token').textContent, '');
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.at(-1).body, { session_token: token, board: null, selection: null });
});

test('selection changed during pairing is sent only after the initial acknowledgment', async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { calls, click, select } = setup(t, board(), { hold: promise });
  const pending = click(connect);
  for (let i = 0; i < 1000 && calls.length < 2; i++) await tick();
  await select(0);
  await select(1);
  assert.equal(calls.length, 2);
  assert.deepEqual(copies, []);
  resolve();
  await pending;
  await tick();
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1).body.selection.pin, '2');
});

test('stop while waiting for session creation sends no board data', async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { calls, click, find } = setup(t, board(), { holdSession: promise });
  const pending = click(connect);
  for (let i = 0; i < 1000 && !calls.length; i++) await tick();
  assert.equal(find('Ngừng chia sẻ').hidden, false);
  click('Ngừng chia sẻ');
  resolve();
  await pending;
  assert.deepEqual(calls.map(c => c.path), ['/bridge/session']);
  assert.deepEqual(copies, []);
});

const limited = (seconds = '2') => Response.json({ code: 'RATE_LIMIT', retry_after_seconds: 7 },
  { status: 429, headers: seconds ? { 'Retry-After': seconds } : {} });
async function waiting({ timers }) {
  for (let i = 0; i < 10000 && !timers.size; i++) await tick();
  assert.equal(timers.size, 1);
  return [...timers.values()][0];
}

for (const n of [1, 2, 4]) test('429 at request ' + n + ' retries only that request', async t => {
  const env = setup(t, board(14001, 'V'), {
    intercept: (_, __, i) => i === n ? limited(n === 2 ? '' : '2') : null,
  });
  const pending = env.click(connect);
  assert.equal(await waiting(env), n === 2 ? 7100 : 2100);
  assert.deepEqual(copies, []);
  assert.equal(env.calls.length, n);
  await env.advance();
  await pending;
  assert.deepEqual(env.calls[n - 1], env.calls[n]);
  assert.equal(env.calls.length, 5);
  assert.match(env.find('state').textContent, /100%/);
  assert.deepEqual(copies, [token]);
});

test('generic proxy 429 waits a minute, stop aborts before session', async t => {
  const env = setup(t, board(), { intercept: () => new Response('Busy', { status: 429 }) });
  const pending = env.click(connect);
  assert.equal(await waiting(env), 60100);
  env.click('Ngừng chia sẻ');
  await pending;
  assert.equal(env.timers.size, 0);
  assert.equal(env.calls.length, 1);
  assert.deepEqual(copies, []);
});

test('bounded index retries wait again before an acknowledged downgrade', async t => {
  const env = setup(t, board(), { intercept: path => path.endsWith('net-index') ? limited() : null });
  const pending = env.click(connect);
  for (let i = 0; i < 3; i++) {
    await waiting(env);
    assert.equal(env.calls.length, 3 + i);
    assert.deepEqual(copies, []);
    await env.advance();
  }
  await pending;
  assert.equal(env.calls.at(-1).body.mode, 'selection_only');
  assert.deepEqual(copies, [token]);
  assert.match(env.find('scope').textContent, /Không tra cứu/);
});

test('429 on downgrade resamples the latest pin and waits for scope ACK', async t => {
  const env = setup(t, board(), { capacity: true, intercept: (_, __, n) => n === 4 ? limited() : null });
  const pending = env.click(connect);
  await waiting(env);
  await env.select(1);
  assert.deepEqual(copies, []);
  assert.equal(env.find('token').textContent, '');
  await env.advance();
  await pending;
  assert.deepEqual(env.calls.slice(-2).map(c => c.body.mode), ['selection_only', 'selection_only']);
  assert.equal(env.calls.at(-1).body.selection.pin, '2');
  assert.deepEqual(copies, [token]);
});

test('coalesce force and automatic sends during rate limit, including clear', async t => {
  const env = setup(t, board(), { intercept: (_, __, n) => n === 4 ? limited() : null });
  await env.click(connect);
  await env.select(0);
  await waiting(env);
  for (let i = 0; i < 50; i++) env.click('Gửi chân đã chọn');
  await env.select(1);
  await env.select(null);
  assert.equal(env.calls.length, 4);
  await env.advance();
  assert.equal(env.calls.length, 5);
  assert.equal(env.calls.at(-1).body.selection, null);
  assert.ok(env.calls.at(-1).body.board);
});

for (const action of ['stop', 'revision', 'expiry']) test(action + ' cancels sleeping upload', async t => {
  const env = setup(t, board(), { intercept: (_, __, n) => n === 3 ? limited() : null });
  const pending = env.click(connect);
  await waiting(env);
  if (action === 'stop') env.click('Ngừng chia sẻ');
  if (action === 'revision') { store.rawBoard = store.board = board(); store.notify(); }
  if (action === 'expiry') env.expire();
  await pending;
  assert.equal(env.timers.size, 0);
  assert.equal(env.calls.length, action === 'expiry' ? 3 : 4);
  if (action !== 'expiry') assert.equal(env.calls.at(-1).body.board, null);
  assert.deepEqual(copies, []);
  assert.equal(env.find('token').textContent, '');
});

for (const succeeds of [true, false]) test('stop quota, confirmed=' + succeeds, async t => {
  const env = setup(t, board(), { intercept: (_, __, n, query) =>
    query === '?revoke=1' && (!succeeds || n === 4) ? limited() : null });
  await env.click(connect);
  env.click('Ngừng chia sẻ');
  await waiting(env);
  assert.equal(env.find('token').textContent, '');
  await env.select(1);
  await env.advance();
  if (!succeeds) await env.advance();
  assert.equal(env.timers.size, 0);
  assert.equal(env.calls.length, succeeds ? 5 : 6);
  for (const c of env.calls.slice(3))
    assert.deepEqual(c.body, { session_token: token, board: null, selection: null });
  assert.match(env.find('state').textContent, succeeds ? /Máy chủ xác nhận/ : /Chưa xác nhận/);
});
