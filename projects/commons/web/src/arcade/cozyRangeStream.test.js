// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithRetry, openResumableStream, pauseFor } from '../../../backend/arcade/game_web/cozy-range-stream.mjs';

const pause = async () => {};
const tag = '"v1"';

function reply(parts, { from, etag = tag, cancel } = {}) {
  const headers = { ETag: etag };
  if (from != null) headers['Content-Range'] = 'bytes ' + from + '-3/4';
  const body = new ReadableStream({
    pull(controller) {
      const bytes = parts.shift();
      if (bytes instanceof Error) controller.error(bytes);
      else if (bytes) controller.enqueue(Uint8Array.from(bytes));
      else controller.close();
    },
    cancel,
  }, { highWaterMark: 0 });
  return new Response(body, { status: from == null ? 200 : 206, headers });
}

async function collect(reader) {
  const bytes = [];
  for (;;) {
    const part = await reader.read();
    if (part.done) return bytes;
    bytes.push(...part.value);
  }
}

afterEach(() => {
  if (vi.isFakeTimers()) {
    const timers = vi.getTimerCount();
    vi.useRealTimers();
    expect(timers).toBe(0);
  }
});

it('opens lazily and finishes without reconnecting', async () => {
  const connect = vi.fn(() => reply([[1], [2, 3, 4]]));
  const stream = openResumableStream({ connect, size: 4 });
  expect(connect).not.toHaveBeenCalled();
  expect(await collect(stream)).toEqual([1, 2, 3, 4]);
  expect(connect).toHaveBeenCalledExactlyOnceWith({ received: 0, headers: {} });
  expect((await stream.read()).done).toBe(true);
});

it('resumes a dropped reader from its first missing byte with the same strong ETag', async () => {
  const connect = vi.fn()
    .mockReturnValueOnce(reply([[1, 2], new Error('drop')]))
    .mockReturnValueOnce(reply([[3, 4]], { from: 2 }));
  const stream = openResumableStream({ connect, size: 4, pause, requireStrongEtag: true });
  expect(await collect(stream)).toEqual([1, 2, 3, 4]);
  expect(connect).toHaveBeenLastCalledWith({ received: 2, headers: { Range: 'bytes=2-' } });
});

it('recovers short EOF and counts only new bytes when a server starts over', async () => {
  const used = { breaks: 0, thrownAway: 0 };
  const onPart = vi.fn(), onBytes = vi.fn();
  const connect = vi.fn(() => reply([[1], [2, 3, 4]]));
  const stream = openResumableStream({ initialResponse: reply([[1, 2]]), connect, size: 4, used, pause, onPart, onBytes });
  expect(await collect(stream.getReader())).toEqual([1, 2, 3, 4]);
  expect(connect).toHaveBeenCalledExactlyOnceWith({ Range: 'bytes=2-' });
  expect(used).toEqual({ breaks: 1, thrownAway: 2 });
  expect(onPart).toHaveBeenCalledTimes(3);
  expect(onBytes.mock.calls).toEqual([[2], [2]]);
});

it('stops replaying more than a file across attempts and cancels the response', async () => {
  const cancel = vi.fn();
  const used = { breaks: 2, thrownAway: 3 };
  const stream = openResumableStream({
    initialResponse: reply([[1, 2]]), connect: () => reply([[1, 2, 3, 4]], { cancel }), used, size: 4, pause,
  });
  await expect(collect(stream)).rejects.toMatchObject({ spent: true });
  expect(used.thrownAway).toBe(5);
  expect(cancel).toHaveBeenCalledOnce();
});

it.each(['weak', 'changed', 'offset', 'malformed'])('refuses an unsafe resume (%s)', async kind => {
  const first = reply([[1, 2]], { etag: kind === 'weak' ? 'W/"v1"' : tag });
  const next = reply([[3, 4]], { from: kind === 'offset' ? 3 : 2, etag: kind === 'changed' ? '"v2"' : tag });
  if (kind === 'malformed') next.headers.delete('Content-Range');
  const connect = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(next);
  await expect(collect(openResumableStream({ connect, size: 4, pause, requireStrongEtag: true })))
    .rejects.toMatchObject({ final: true });
  if (kind === 'weak') expect(connect).toHaveBeenCalledOnce();
});

it.each(['changed', '416', 'thrown 416'])('requests a whole-file restart for a preopened response (%s)', async kind => {
  const connect = () => {
    if (kind === 'changed') return reply([[3, 4]], { from: 2, etag: '"v2"' });
    if (kind === '416') return new Response(null, { status: 416 });
    throw Object.assign(new Error('range'), { status: 416, final: true });
  };
  const stream = openResumableStream({ initialResponse: reply([[1, 2]]), connect, size: 4, pause });
  await expect(collect(stream)).rejects.toMatchObject({ restart: true });
});

it('limits repeated breaks even as new bytes reset consecutive failures', async () => {
  const connect = vi.fn(() => reply([[2]], { from: 1 }));
  const stream = openResumableStream({ initialResponse: reply([[1]]), connect, size: 4, pause, maxBreaks: 1 });
  await expect(collect(stream)).rejects.toMatchObject({ spent: true });
  expect(connect).toHaveBeenCalledOnce();
});

it('cancels a stalled read on abort without reconnecting', async () => {
  const controller = new AbortController();
  const cancel = vi.fn();
  const initialResponse = new Response(new ReadableStream({ cancel }));
  const stream = openResumableStream({ initialResponse, size: 4, signal: controller.signal });
  const result = stream.read();
  await Promise.resolve();
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(cancel).toHaveBeenCalledOnce();
});

it('resolves or rejects an aborted pause and clears its timer', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const early = pauseFor(1000, controller.signal);
  const reject = pauseFor(1000, controller.signal, { rejectOnAbort: true });
  controller.abort();
  await expect(early).resolves.toBeUndefined();
  await expect(reject).rejects.toMatchObject({ name: 'AbortError' });
  await expect(pauseFor(1000, controller.signal)).resolves.toBeUndefined();
  const normal = pauseFor(10);
  await vi.advanceTimersByTimeAsync(10);
  await normal;
});

it('caps Retry-After, backs off on dropped reads, and stops on success', async () => {
  const fetchFn = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '90' } }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(new Response('ok'));
  const read = vi.fn().mockRejectedValueOnce(new Error('short')).mockImplementation(response => response.text());
  const waits = [];
  const onWaiting = vi.fn();
  const result = await fetchWithRetry('/', {}, { fetchFn, read, onWaiting, maxDelayMs: 3000, pause: ms => waits.push(ms) });
  expect(result).toBe('ok');
  expect(waits).toEqual([3000, 1500, 3000]);
  expect(onWaiting).toHaveBeenCalledTimes(3);
});

it('honors final errors and never waits after the last attempt', async () => {
  const fetchFn = vi.fn(() => new Response(null, { status: 429 }));
  const wait = vi.fn();
  const read = () => { throw Object.assign(new Error('bad request'), { final: true }); };
  await expect(fetchWithRetry('/', {}, { fetchFn, read, pause: wait })).rejects.toThrow('bad request');
  expect(wait).not.toHaveBeenCalled();
  await expect(fetchWithRetry('/', {}, { fetchFn, pause: wait, retryStatuses: [429], maxAttempts: 2 }))
    .rejects.toMatchObject({ cause: { status: 429 } });
  expect(wait).toHaveBeenCalledOnce();
});

it('aborts a retry in backoff without another fetch', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const fetchFn = vi.fn(() => new Response(null, { status: 503 }));
  const result = fetchWithRetry('/', { signal: controller.signal }, { fetchFn });
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetchFn).toHaveBeenCalledOnce();
});

it('cancels a pending retry and makes no more connections', async () => {
  vi.useFakeTimers();
  const connect = vi.fn(() => reply([[1, 2]]));
  const stream = openResumableStream({ connect, size: 4 });
  await stream.read();
  const pending = stream.read();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(1);
  await stream.cancel();
  expect(await pending).toEqual({ done: true });
  expect(connect).toHaveBeenCalledOnce();
});

it('allows a checksum-verified caller to opt out of tag comparison', async () => {
  const stream = openResumableStream({
    initialResponse: reply([[1, 2]]), size: 4, pause, checkEtag: false,
    connect: () => reply([[3, 4]], { from: 2, etag: '"new"' }),
  });
  expect(await collect(stream)).toEqual([1, 2, 3, 4]);
});

it('rejects conflicting totals and excess bytes before passing them to a writer', async () => {
  const oversized = reply([[1, 2, 3, 4, 5]]);
  const wrongTotal = reply([[1, 2, 3, 4]], { from: 0 });
  wrongTotal.headers.set('Content-Range', 'bytes 0-3/5');
  for (const initialResponse of [oversized, wrongTotal]) {
    const stream = openResumableStream({ initialResponse, size: 4 });
    await expect(stream.read()).rejects.toMatchObject({ restart: true });
  }
});

it('backs off until the consecutive retry budget runs out or the download is unwanted', async () => {
  const connect = vi.fn(async () => { throw new Error('offline'); });
  const waits = [];
  const stream = openResumableStream({ connect, size: 4, maxTries: 3, pause: ms => waits.push(ms) });
  await expect(stream.read()).rejects.toMatchObject({ spent: true });
  expect(waits).toEqual([500, 1000]);
  const unwanted = openResumableStream({ connect, size: 4, wanted: () => false, pause: ms => waits.push(ms) });
  await expect(unwanted.read()).rejects.toThrow('offline');
  expect(waits).toHaveLength(2);
});
