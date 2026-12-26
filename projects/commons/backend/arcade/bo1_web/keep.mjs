// The lobby shows this page hidden, so the game's files land in the same browser store the game reads from.
import { KEEP_BYTES, STORE, bytesOf, knows, partsFor, partsToDrop } from './parts.mjs';

const AT_ONCE = 4;
const TRIES = 24;
const LOOK_AGAIN_MS = 30000;
const SPARE_BYTES = 200e6;
export const PLAYING_LOCK = 'cozy-bo1-playing';
export const KEEPING_LOCK = 'cozy-bo1-keeping';

const wait = (ms, signal) => new Promise((done) => {
  if (signal.aborted) { done(); return; }
  const id = setTimeout(done, ms);
  signal.addEventListener('abort', () => { clearTimeout(id); done(); }, { once: true });
});

async function ask(url, token, signal, range = '') {
  for (let tries = 1; ; tries += 1) {
    const reply = await fetch(url, { signal, headers: { 'X-Cozy-Fridge-Token': token, ...(range && { Range: range }) } })
      .catch((err) => { if (signal.aborted || tries >= TRIES) throw err; return null; });
    if (reply?.ok) return reply;
    if (tries >= TRIES || (reply && ![429, 502, 503, 504].includes(reply.status))) throw new Error(`${reply?.status} ${url}`);
    await wait(Math.min(8, Math.max(1, Number(reply?.headers.get('Retry-After')) || 2)) * 1000, signal);
    signal.throwIfAborted();
  }
}

async function manifestsOf(token, signal) {
  const [game, update] = await Promise.all(['game', 'update'].map(async (area) =>
    (await (await ask(`/arcade/bo1/fridge/${area}/manifest.json`, token, signal)).json()).files || []));
  return { game, update };
}

async function fetchPart(store, part, token, signal) {
  const path = part.path.split('/').map(encodeURIComponent).join('/');
  const reply = await ask(`/arcade/bo1/fridge/${part.area}/${path}`, token, signal, `bytes=${part.start}-${part.start + part.length - 1}`);
  const bytes = await reply.arrayBuffer();
  const tag = (reply.headers.get('ETag') || '').replace(/^W\//, '').replaceAll('"', '');
  if (reply.status !== 206 || tag !== part.sha256 || bytes.byteLength !== part.length) throw new Error(`wrong part of ${part.path}`);
  await store.put(part.name, new Response(bytes, {
    headers: { 'Content-Type': 'application/octet-stream', 'X-Total-Size': String(part.total) },
  }));
}

const namesIn = async (store) => (await store.keys()).map((request) => request.url);

// A running game may read any of its parts at any time, so nothing is dropped while one is open.
const whileNobodyPlays = (work) => navigator.locks.request(PLAYING_LOCK, { ifAvailable: true }, (lock) => (lock ? work() : null));

async function hasAll(store, parts) {
  const names = new Set(await namesIn(store));
  return parts.every((p) => names.has(p.name));
}

// Resolves with the store and parts once every part is in it, and with nothing when the browser has no room for them.
export async function keepFiles({ token, mode, map }, signal, tell) {
  const store = await caches.open(STORE);
  const manifests = await manifestsOf(token, signal);
  const parts = partsFor(manifests, mode, map);
  if (!parts.length) throw new Error(`no file list for ${map}`);
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  let names = await namesIn(store);
  const drop = partsToDrop(names, parts, manifests);
  if (drop.length) {
    // One lock for each part, so a game that starts now waits for one part at most.
    for (const name of drop) {
      signal.throwIfAborted();
      if (!await whileNobodyPlays(async () => { await store.delete(name); return true; })) break;
    }
    names = await namesIn(store);
  }
  const have = new Set(names);
  const missing = parts.filter((p) => !have.has(p.name));
  const missingBytes = missing.reduce((sum, p) => sum + p.length, 0);
  let done = total - missingBytes;
  const percent = () => Math.min(99, Math.floor((done / total) * 100));
  if (missing.length) {
    if (bytesOf(names) + missingBytes > KEEP_BYTES) throw new Error('a game is open, so nothing can make way');
    const { quota = Infinity, usage = 0 } = await navigator.storage.estimate();
    if (quota - usage < missingBytes + SPARE_BYTES) return null;
    tell(percent());
    const queue = [...missing];
    let full = false;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let part = queue.shift(); part && !full; part = queue.shift()) {
        signal.throwIfAborted();
        try {
          await fetchPart(store, part, token, signal);
        } catch (err) {
          if (err?.name !== 'QuotaExceededError') throw err;
          full = true;
          return;
        }
        done += part.length;
        tell(percent());
      }
    }));
    if (full) return null;
  }
  signal.throwIfAborted();
  if (!await hasAll(store, parts)) throw new Error('the browser dropped a part');
  tell(100);
  return { store, parts };
}

let running = null;
let finished = Promise.resolve();

// Two rooms open at once would each throw out what the other just downloaded.
const oneRoomAtATime = (work) => navigator.locks.request(KEEPING_LOCK, { ifAvailable: true }, (lock) => {
  if (!lock) throw new Error('another room is getting its map');
  return work();
});

// tell(percent), or tell(null) once when this attempt is over. The lobby decides when to try again, unless full.
export function start(wanted, tell) {
  running?.abort();
  const run = new AbortController();
  running = run;
  const say = (percent, full) => { if (!run.signal.aborted) tell(percent, full); };
  const before = finished;
  const attempt = async () => {
    await before;
    run.signal.throwIfAborted();
    await oneRoomAtATime(keep);
  };
  const keep = async () => {
    const kept = await keepFiles(wanted, run.signal, say);
    if (!kept) { say(null, true); return; }
    do {
      await wait(LOOK_AGAIN_MS, run.signal);
    } while (!run.signal.aborted && await hasAll(kept.store, kept.parts));
    say(null);
  };
  finished = attempt().catch(() => say(null)).finally(() => run.abort());
  return finished;
}

if (typeof window !== 'undefined' && window.parent !== window) {
  window.addEventListener('message', ({ source, origin, data }) => {
    if (source !== window.parent || data?.type !== 'bo1-keep') return;
    const { token, mode, map } = data;
    if (typeof token !== 'string' || !knows(mode, map)) { running?.abort(); return; }
    start({ token, mode, map }, (percent, full = false) => source.postMessage({ type: 'bo1-kept', map, percent, full }, origin));
  });
  window.parent.postMessage({ type: 'bo1-keep-open' }, '*');
}
