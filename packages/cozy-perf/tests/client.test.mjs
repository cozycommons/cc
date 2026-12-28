import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLoadTracker, createPerfClient, loadEvent, newTraceId, parseTraceFromRequestId, readCozyPerf, readGameMessage, requestIdFor,
} from '../src/index.mjs';
import { problems } from './schema.mjs';

const OUTBOX = 'cozy.perf.outbox.v1';
const memory = (entries = {}) => ({ entries, getItem(key) { return this.entries[key] ?? null; }, setItem(key, value) { this.entries[key] = value; } });
const event = (extra) => ({ trace: newTraceId(), stage: 'warm', status: 'ready', ...extra });
const outboxOf = (storage) => JSON.parse(storage.getItem(OUTBOX) ?? '[]');

function serve(t, reply = () => ({ ok: true, status: 204 })) {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent.push({ url, ...options, json: JSON.parse(options.body) });
    return reply(sent.length);
  });
  return sent;
}
const client = (options) => createPerfClient({ endpoint: 'https://perf.example/v1/events', app: 'kids', build: '46c7eee', ...options });

test('trace ids are sixteen hex characters and come back out of a request id', () => {
  const traces = Array.from({ length: 500 }, newTraceId);
  assert.ok(traces.every((trace) => /^[0-9a-f]{16}$/.test(trace)));
  assert.equal(new Set(traces).size, 500);
  assert.equal(requestIdFor(traces[0], 3), `cz-${traces[0]}-3`);
  assert.match(requestIdFor(traces[0], 999_999), /^[A-Za-z0-9._-]{4,64}$/, 'the API keeps only ids like this');
  assert.deepEqual(parseTraceFromRequestId(requestIdFor(traces[0], 3)), { trace: traces[0], seq: 3 });
  for (const other of ['', null, undefined, 'a1b2c3d4e5f6', 'cz-xyz-1', `cz-${traces[0]}`, `cz-${traces[0]}-1-2`]) {
    assert.equal(parseTraceFromRequestId(other), null);
  }
});

test('an event goes out as plain text that needs no preflight', async (t) => {
  const sent = serve(t);
  const storage = memory();
  const perf = client({ storage, getTicket: async () => 'pt1.ticket' });
  await perf.emit(event());
  const [{ url, method, keepalive, credentials, headers, json }] = sent;
  assert.deepEqual([url, method, keepalive, credentials, headers], ['https://perf.example/v1/events', 'POST', true, 'omit', { 'Content-Type': 'text/plain' }]);
  assert.equal(json.ticket, 'pt1.ticket');
  assert.deepEqual([json.v, json.events.length, json.events[0].app, json.events[0].build], [1, 1, 'kids', '46c7eee']);
  assert.equal(outboxOf(storage).length, 0);
  assert.ok(!storage.entries[OUTBOX].includes('pt1.ticket'));
  perf.close();
});

test('events that could not be sent survive a reload and go out at the next start', async (t) => {
  const storage = memory();
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Failed to fetch'); });
  const before = client({ storage });
  await before.emit(event({ game: 'bath-time' }));
  await before.emit(event({ game: 'snack-time' }));
  before.close();
  assert.equal(outboxOf(storage).length, 2);

  const sent = serve(t);
  const after = client({ storage });
  await after.flush();
  assert.deepEqual(sent.flatMap(({ json }) => json.events.map(({ game }) => game)), ['bath-time', 'snack-time']);
  assert.equal(outboxOf(storage).length, 0);
  after.close();
});

test('coming back online sends what waited', async (t) => {
  const page = new EventTarget();
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Failed to fetch'); });
  const had = [globalThis.addEventListener, globalThis.removeEventListener];
  globalThis.addEventListener = page.addEventListener.bind(page);
  globalThis.removeEventListener = page.removeEventListener.bind(page);
  t.after(() => { [globalThis.addEventListener, globalThis.removeEventListener] = had; });
  const perf = client({ storage: memory() });
  await perf.emit(event());
  const sent = serve(t);
  page.dispatchEvent(new Event('online'));
  await perf.flush();
  assert.equal(sent.length, 1);
  perf.close();
  await perf.emit(event());
  page.dispatchEvent(new Event('online'));
  assert.equal(sent.length, 2, 'closed: only the emit sent');
});

test('the outbox keeps the newest twenty', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Failed to fetch'); });
  const storage = memory();
  const perf = client({ storage });
  for (let n = 0; n < 25; n += 1) await perf.emit(event({ request_count: n }));
  assert.deepEqual(outboxOf(storage).map(({ request_count: n }) => n), Array.from({ length: 20 }, (_, n) => n + 5));
  perf.close();
});

test('what waited for more than a day is dropped, and the rest keeps its photo code', async (t) => {
  const sent = serve(t);
  const now = Date.now();
  const failure = (hours) => ({ ...event({ status: 'stuck', photo_code: 'CZ-CJF7-A8W5' }), v: 1, id: `${hours}h`, app: 'kids', at: now - hours * 3_600_000 });
  const storage = memory({ [OUTBOX]: JSON.stringify([failure(30), failure(23)]) });
  await client({ storage }).flush();
  assert.deepEqual(sent.flatMap(({ json }) => json.events).map(({ id, photo_code: code }) => [id, code]), [['23h', 'CZ-CJF7-A8W5']]);
  assert.equal(outboxOf(storage).length, 0);
});

test('a beacon is never over 4096 bytes, and an event that cannot fit is dropped', async (t) => {
  const sent = serve(t);
  const storage = memory();
  const waiting = Array.from({ length: 20 }, (_, n) => ({ id: String(n), text: 'é'.repeat(n === 7 ? 3000 : 300) }));
  storage.setItem(OUTBOX, JSON.stringify(waiting));
  const perf = client({ storage });
  await perf.flush();
  assert.ok(sent.length > 1);
  assert.ok(sent.every(({ body }) => Buffer.byteLength(body) <= 4096));
  assert.deepEqual(sent.flatMap(({ json }) => json.events.map(({ id }) => Number(id))), waiting.map((_, n) => n).filter((n) => n !== 7));
  assert.equal(outboxOf(storage).length, 0);
  perf.close();
});

test('a busy server or an old ticket keeps the events, and refused content does not come back', async (t) => {
  for (const [status, left] of [[503, 1], [429, 1], [401, 1], [400, 0], [413, 0], [422, 0]]) {
    const storage = memory();
    const sent = serve(t, () => ({ ok: false, status }));
    const perf = client({ storage });
    await perf.flush();
    await perf.emit(event());
    assert.deepEqual([status, sent.length, outboxOf(storage).length], [status, 1, left]);
    perf.close();
    t.mock.restoreAll();
  }
});

test('full or missing storage neither throws nor sends the same event twice', async (t) => {
  const sent = serve(t);
  const full = { getItem: () => JSON.stringify([event({ id: 'old' })]), setItem() { throw new Error('QuotaExceededError'); } };
  for (const storage of [undefined, null, full]) {
    sent.length = 0;
    const perf = client({ storage });
    await perf.emit(event());
    await perf.emit(event());
    const ids = sent.flatMap(({ json }) => json.events.map(({ id }) => id));
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.length >= 2);
    perf.close();
  }
});

test('a damaged outbox does not break the page', async (t) => {
  for (const saved of ['{', '{}', '7', '"text"', 'null']) {
    const sent = serve(t);
    const storage = memory({ [OUTBOX]: saved });
    const perf = client({ storage });
    await perf.emit(event());
    assert.equal(outboxOf(storage).length, 0, saved);
    assert.ok(sent.length >= 1);
    perf.close();
    t.mock.restoreAll();
  }
});

test('an event emitted right after the start is sent at once', async (t) => {
  const sent = serve(t);
  const perf = client({ storage: memory() });
  perf.emit(event());
  perf.emit(event());
  await perf.flush();
  assert.equal(sent.flatMap(({ json }) => json.events).length, 2);
  perf.close();
});

test('without an endpoint nothing is sent', async (t) => {
  const sent = serve(t);
  const storage = memory();
  const perf = client({ endpoint: '', storage });
  await perf.emit(event());
  assert.deepEqual([sent.length, outboxOf(storage).length], [0, 1]);
  perf.close();
});

test('the events a tracker makes match the schema', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = serve(t);
  const perf = client({ storage: memory() });
  const states = [];
  const first = createLoadTracker({ onChange: (state) => states.push(state) });
  t.mock.timers.tick(5000);
  first.fail('timeout');
  first.retry().ready();
  const message = readGameMessage({ type: 'cozy-game-painted', transferBytes: 10.4, requestCount: 0, cachedCount: 5 });
  for (const state of states) await perf.emit(loadEvent(state, { surface: 'kids', game: 'bath-time', request_id: requestIdFor(state.trace, 1), ...message }));
  const events = sent.flatMap(({ json }) => json.events);
  assert.deepEqual(events.map(({ status }) => status), ['loading', 'slow', 'stuck', 'error', 'retry', 'loading', 'ready']);
  for (const one of events) assert.deepEqual(problems('LoadEvent', one), [], JSON.stringify(one));
  assert.notDeepEqual(problems('LoadEvent', { ...events[0], user_email: 'x' }), []);
  assert.notDeepEqual(problems('LoadEvent', { ...events[0], stage: 'nowhere' }), []);
  perf.close();
});

test('game messages say what loaded and from where', () => {
  assert.equal(readGameMessage({ type: 'cozy-game-ready' }).outcome, 'ready');
  assert.equal(readGameMessage({ type: 'arcade-ready' }).outcome, 'ready');
  const cacheOf = (requestCount, cachedCount) => readGameMessage({ type: 'cozy-game-painted', requestCount, cachedCount }).cache;
  assert.deepEqual([cacheOf(0, 5), cacheOf(2, 5), cacheOf(2, 0), cacheOf(0, 0), cacheOf(), cacheOf(null, null)], ['hit', 'partial', 'miss', 'unknown', 'unknown', 'unknown']);
  assert.equal(readGameMessage({ type: 'cozy-game-painted', transferBytes: -1 }).transfer_bytes, undefined);
  for (const other of [null, undefined, 'text', {}, { type: 'toString' }, { type: 'arcade-error' }]) assert.equal(readGameMessage(other), null);
});

test('a game’s own load numbers are read from window.__cozyPerf', () => {
  const perf = { snapshot: () => ({ bootMs: 812.6, playableMs: null, coldBytes: 4096 }) };
  assert.deepEqual(readCozyPerf(perf), { ready_ms: 813, first_frame_ms: undefined, transfer_bytes: 4096 });
  assert.deepEqual(readCozyPerf(undefined), { ready_ms: undefined, first_frame_ms: undefined, transfer_bytes: undefined });
});
