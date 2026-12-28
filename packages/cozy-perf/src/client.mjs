import { newTraceId } from './trace.mjs';

const OUTBOX = 'cozy.perf.outbox.v1';
const count = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined);

export function createPerfClient({ endpoint, app, build, getTicket, storage = globalThis.localStorage }) {
  let held = [];
  let last = Promise.resolve();
  const read = () => {
    try { return [].concat(JSON.parse(storage.getItem(OUTBOX)) ?? []).filter((event) => !(event.at < Date.now() - 864e5)); } catch { return held; }
  };
  const write = (events) => {
    held = events.slice(-20);
    try { storage.setItem(OUTBOX, JSON.stringify(held)); } catch { storage = null; }
  };

  async function send() {
    for (let waiting = read(); endpoint && waiting.length; waiting = read()) {
      const ticket = await getTicket?.();
      const pack = (size) => JSON.stringify({ v: 1, ticket, events: waiting.slice(0, size) });
      let size = waiting.length;
      while (size && new TextEncoder().encode(pack(size)).length > 4096) size -= 1;
      if (size) {
        const { ok, status } = await fetch(endpoint, {
          method: 'POST', keepalive: true, credentials: 'omit', headers: { 'Content-Type': 'text/plain' }, body: pack(size),
        });
        if (!ok && ![400, 413, 422].includes(status)) return;
      }
      const done = waiting.slice(0, size || 1).map((event) => event.id);
      write(read().filter((event) => !done.includes(event.id)));
    }
  }
  const flush = () => (last = last.then(send).catch(() => {}));

  globalThis.addEventListener?.('online', flush);
  flush();
  return {
    flush,
    emit(event) {
      write([...read(), { v: 1, id: newTraceId(), at: Date.now(), app, build, ...event }]);
      return flush();
    },
    close: () => globalThis.removeEventListener?.('online', flush),
  };
}

export const loadEvent = ({ trace, parentTrace, stage, status, errorClass, code }, extra) => (
  { trace, stage, status, parent_trace: parentTrace, error_class: errorClass, photo_code: code, ...extra });

export function readGameMessage(data) {
  const outcome = { __proto__: null, 'cozy-game-ready': 'ready', 'arcade-ready': 'ready', 'cozy-game-painted': 'painted' }[data?.type];
  const [requests, cached] = [data?.requestCount, data?.cachedCount].map(count);
  const cache = requests + cached > 0 ? (!cached ? 'miss' : requests ? 'partial' : 'hit') : 'unknown';
  return outcome ? { outcome, cache, transfer_bytes: count(data.transferBytes), request_count: requests, cached_count: cached } : null;
}

export function readCozyPerf(perf = globalThis.__cozyPerf) {
  const { bootMs, playableMs, coldBytes } = perf?.snapshot?.() ?? {};
  return { ready_ms: count(bootMs), first_frame_ms: count(playableMs), transfer_bytes: count(coldBytes) };
}
