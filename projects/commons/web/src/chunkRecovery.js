import { newTraceId } from '@cozy/perf/trace.mjs';
import { isAutomated } from './perf/automated.js';
import { sender } from './perf/perfClient.js';
import { wasOptional } from './optionalImport.js';

// The same budget as boot.js, which does this job when the entry script itself is missing.
const RELOADS = 'cozy.reloads.v1';
const MISSED = 'cozy.boot.missed.v1';
const FAILED = 'cozy.boot.failed.v1';
const WINDOW_MS = 10 * 60_000;
// A release has old and new servers side by side for a while, so the later tries wait for it to end.
const DELAYS_MS = [0, 5_000, 15_000];
const ASK_LIMIT_MS = 4_000;
// A page that is still here this long after its reload began did not go.
const STUCK_MS = 10_000;

export function isChunkLoadError(error) {
  return error?.name === 'ChunkLoadError' || /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i.test(error?.message || '');
}

// Vite's words for a stylesheet that a chunk needs.
export const isStyleLoadError = error => /Unable to preload CSS/i.test(error?.message || '');

// Safari remembers that a linked file was not found, and answers the import after a reload with that, without
// asking again. A fetch that revalidates replaces what it remembers. Files that are fine only cost a 304.
function askAgain() {
  const files = [...document.querySelectorAll('link[href^="/assets/"]')]
    .map(({ href }) => fetch(href, { cache: 'no-cache' }).then(answer => answer.blob()).catch(() => {}));
  return Promise.race([Promise.all(files), new Promise(done => { setTimeout(done, ASK_LIMIT_MS); })]);
}

export const reloadFresh = (reload = () => window.location.reload()) => askAgain().then(() => reload());

const report = () => sender.emit({ trace: newTraceId(), stage: 'chunk', status: 'retry', error_class: 'chunk_load', surface: 'commons' });

const place = () => window.location.pathname + window.location.search;
const TOUCHED = ['pointerdown', 'keydown', 'input'];
let pending = null;

const ignoreTouches = () => TOUCHED.forEach(type => window.removeEventListener(type, callOff, true));

function callOff() {
  if (!pending) return;
  clearTimeout(pending.timer);
  ignoreTouches();
  pending = null;
  window.cozyReloading = false;
}

// A reload that was right when the file went missing is wrong once someone is somewhere else, or busy with a page that works.
function reloadSoon(reload, wait, fullPage) {
  const mine = { from: place(), timer: null };
  const stillWanted = () => {
    // Without a network the page would be lost and not only this part of it.
    if (pending === mine && (place() !== mine.from || navigator.onLine === false)) callOff();
    return pending === mine;
  };
  pending = mine;
  window.cozyReloading = true;
  if (!fullPage) TOUCHED.forEach(type => window.addEventListener(type, callOff, true));
  mine.timer = setTimeout(() => {
    if (stillWanted()) void askAgain().then(() => {
      if (!stillWanted()) return;
      mine.timer = setTimeout(callOff, STUCK_MS);
      (reload ?? (() => window.location.reload()))();
    });
  }, wait);
}

// True when a reload is on its way. Written down before reloading, so that a fresh document counts it too.
// If storage is unavailable, leave the error visible instead of risking a loop.
// `fullPage`: whether a loading or error screen is all there is, so nothing is lost by a later reload. A part of a page
// that works gets only the reload at once, and none if someone uses the page first.
export function recoverChunkLoad(error, { storage = () => window.sessionStorage, reload, fullPage = true } = {}) {
  if (!isChunkLoadError(error)) return false;
  if (pending && pending.from !== place()) callOff();
  // boot.js sets this too. A reload aborts the files still on their way, and those must not count as missing.
  if (window.cozyReloading) {
    if (fullPage) ignoreTouches();
    return true;
  }
  if (navigator.onLine === false) return false;
  let wait;
  try {
    const store = storage();
    const recent = [].concat(JSON.parse(store.getItem(RELOADS)) ?? []).filter(at => Date.now() - at < WINDOW_MS);
    if (recent.length >= (fullPage ? DELAYS_MS.length : 1)) return false;
    const next = JSON.stringify([...recent, Date.now()]);
    store.setItem(RELOADS, next);
    if (store.getItem(RELOADS) !== next) return false;
    wait = DELAYS_MS[recent.length];
  } catch {
    return false;
  }
  report();
  reloadSoon(reload, wait, fullPage);
  return true;
}

// What boot.js put on the screen when its reloads ran out, and could not send itself. It keeps its own time, trace and
// photo code, so that the code in a photo finds it.
function reportFailedBoots() {
  // The sender takes nothing from an automated browser, so a person's reports stay for their next visit.
  if (isAutomated()) return;
  try {
    const failed = [].concat(JSON.parse(localStorage.getItem(FAILED)) ?? []);
    localStorage.removeItem(FAILED);
    // `build` first: a page that did not know its build must not be given this one's.
    for (const event of failed) sender.emit({ build: undefined, ...event });
  } catch { /* A private window can refuse this. */ }
}

// The error still reaches whoever asked for the file: hiding it would hand them an empty module.
export function installChunkRecovery(target = window, recover = error => recoverChunkLoad(error, { fullPage: false })) {
  reportFailedBoots();
  try {
    if (sessionStorage.getItem(MISSED)) {
      sessionStorage.removeItem(MISSED);
      report();
    }
  } catch { /* A private window can refuse this. */ }
  // Vite tells this before the importer hears of it, so wait until an optional one has marked its error.
  const listener = ({ payload }) => { setTimeout(() => { if (!wasOptional(payload)) recover(payload); }, 0); };
  target.addEventListener('vite:preloadError', listener);
  return () => target.removeEventListener('vite:preloadError', listener);
}
