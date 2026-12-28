import { newTraceId } from '@cozy/perf/trace.mjs';
import { sender } from './perf/perfClient.js';

// The same budget as public/assets/boot.js, which does this job when the entry script itself is missing.
const RELOADS = 'cozy.reloads.v1';
const MISSED = 'cozy.boot.missed.v1';
const WINDOW_MS = 10 * 60_000;
// A release has old and new servers side by side for a while, so the later tries wait for it to end.
const DELAYS_MS = [0, 5_000, 15_000];
const ASK_LIMIT_MS = 4_000;

export function isChunkLoadError(error) {
  return error?.name === 'ChunkLoadError' || /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i.test(error?.message || '');
}

// Safari remembers that a modulepreload link was not found, and answers the import after a reload with that, without
// asking again. A fetch that revalidates replaces what it remembers. Files that are fine only cost a 304.
function askAgain() {
  const files = [...document.querySelectorAll('link[rel="modulepreload"]')]
    .map(({ href }) => fetch(href, { cache: 'no-cache' }).then(answer => answer.blob()).catch(() => {}));
  return Promise.race([Promise.all(files), new Promise(done => { setTimeout(done, ASK_LIMIT_MS); })]);
}

export const reloadFresh = (reload = () => window.location.reload()) => askAgain().then(() => reload());

const report = () => sender.emit({ trace: newTraceId(), stage: 'chunk', status: 'retry', error_class: 'chunk_load', surface: 'commons' });

// True when a reload is on its way. Written down before reloading, so that a fresh document counts it too.
// If storage is unavailable, leave the error visible instead of risking a loop.
// `waits`: whether the later, slower tries may be used. Only for a screen that has nothing else to show meanwhile.
export function recoverChunkLoad(error, { storage = () => window.sessionStorage, reload, waits = true } = {}) {
  if (!isChunkLoadError(error)) return false;
  // boot.js sets this too. A reload aborts the files still on their way, and those must not count as missing.
  if (window.cozyReloading) return true;
  // Without a network the page would be lost and not only this part of it.
  if (navigator.onLine === false) return false;
  let wait;
  try {
    const store = storage();
    const recent = [].concat(JSON.parse(store.getItem(RELOADS)) ?? []).filter(at => Date.now() - at < WINDOW_MS);
    if (recent.length >= (waits ? DELAYS_MS.length : 1)) return false;
    const next = JSON.stringify([...recent, Date.now()]);
    store.setItem(RELOADS, next);
    if (store.getItem(RELOADS) !== next) return false;
    wait = DELAYS_MS[recent.length];
  } catch {
    return false;
  }
  window.cozyReloading = true;
  report();
  setTimeout(() => { void reloadFresh(reload); }, wait);
  return true;
}

// The error still reaches whoever asked for the file: hiding it would hand them an empty module.
export function installChunkRecovery(target = window, recover = error => recoverChunkLoad(error, { waits: false })) {
  try {
    if (sessionStorage.getItem(MISSED)) {
      sessionStorage.removeItem(MISSED);
      report();
    }
  } catch { /* A private window can refuse this. */ }
  const listener = event => { recover(event.payload); };
  target.addEventListener('vite:preloadError', listener);
  return () => target.removeEventListener('vite:preloadError', listener);
}
