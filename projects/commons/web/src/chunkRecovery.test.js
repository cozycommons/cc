import { execFileSync } from 'node:child_process';
import { readQr } from './perf/readQr.js';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decodePhotoCode } from '@cozy/perf/photoCode.mjs';
import schema from '../../../../packages/cozy-perf/schema.json';
import { credentialPage } from '../csp.js';

const RELOADS = 'cozy.reloads.v1';
const FAILED = 'cozy.boot.failed.v1';
const BUILD = 'd54c3c16575291890d1af3bf2b4c17f03df530e9';
const ENDPOINT = 'https://perf.test/v1/ingest';
const MISSING = new Error('Failed to fetch dynamically imported module: /assets/old.js');
const bootScript = execFileSync(resolve(process.cwd(), 'node_modules/.bin/esbuild'), ['src/boot.js', '--bundle', '--minify', '--format=iife', '--target=es2019'], { encoding: 'utf8' });

let reload;
// What a reload gives the page: every module starts over, and only storage stays.
async function freshDocument() {
  delete window.cozyReloading;
  vi.resetModules();
  return import('./chunkRecovery.js');
}

// The entry script's own document, with its listeners handed back so that a test can fire them.
function bootDocument({ styles = '', pathname = '/arcade/kids' } = {}) {
  delete window.cozyReloading;
  document.head.innerHTML = `<meta name="cozy-build" content="${BUILD}"><meta name="cozy-perf" content="${ENDPOINT}">${styles}`;
  document.body.innerHTML = '<div id="root"><p id="boot" role="status">Loading…</p></div>';
  const on = {};
  new Function('location', 'addEventListener', bootScript)({ reload, pathname }, (type, listener) => { on[type] = listener; });
  const entry = Object.assign(document.createElement('script'), { type: 'module' });
  return { entryMissing: () => on.error({ target: entry }), error: target => on.error({ target }), loaded: () => on.load(), on };
}
const bootText = () => document.getElementById('boot').textContent.trim().replace(/\s+/g, ' ');
const bootStamp = () => readQr(document.querySelector('#boot button svg'));
const spendReloads = () => sessionStorage.setItem(RELOADS, JSON.stringify([1, 2, 3].map(() => Date.now())));
const kept = () => JSON.parse(localStorage.getItem(FAILED)) ?? [];

beforeEach(() => {
  vi.useFakeTimers();
  reload = vi.fn();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  delete window.cozyReloading;
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

it.each([
  MISSING,
  Object.assign(new Error('Loading chunk 1 failed'), { name: 'ChunkLoadError' }),
  new Error('Importing a module script failed.'),
  new Error('Unable to preload CSS for /assets/KidsArcade-old.css'),
])('reloads at most three times, each later than the last, for %s', async error => {
  for (const wait of [0, 5_000, 15_000]) {
    const { recoverChunkLoad } = await freshDocument();
    reload.mockClear();
    expect(recoverChunkLoad(error, { reload })).toBe(true);
    // A second missing file in the same page is part of the same recovery.
    expect(recoverChunkLoad(error, { reload })).toBe(true);
    if (wait) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(reload).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(reload).toHaveBeenCalledOnce();
  }
  const { recoverChunkLoad } = await freshDocument();
  reload.mockClear();
  expect(recoverChunkLoad(error, { reload })).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
});

it('has a new budget for the next release', async () => {
  sessionStorage.setItem(RELOADS, JSON.stringify([1, 2, 3].map(() => Date.now())));
  expect((await freshDocument()).recoverChunkLoad(MISSING, { reload })).toBe(false);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect((await freshDocument()).recoverChunkLoad(MISSING, { reload })).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(reload).toHaveBeenCalledOnce();
});

it('never reloads unrelated errors, without a network, or when storage cannot be used', async () => {
  const { isChunkLoadError, recoverChunkLoad } = await freshDocument();
  expect(isChunkLoadError(new Error('fetch failed'))).toBe(false);
  expect(recoverChunkLoad(new Error('render failed'), { reload })).toBe(false);
  expect(recoverChunkLoad(MISSING, { reload, storage: () => { throw new Error('denied'); } })).toBe(false);
  expect(recoverChunkLoad(MISSING, { reload, storage: () => ({ getItem: () => null, setItem() {} }) })).toBe(false);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  expect(recoverChunkLoad(MISSING, { reload })).toBe(false);
  expect(sessionStorage.getItem(RELOADS)).toBeNull();
  expect(reload).not.toHaveBeenCalled();
});

it('passes a Vite preload error on, and leaves the slower tries to the screen that waits for the file', async () => {
  const dispatch = async () => {
    const { installChunkRecovery, recoverChunkLoad } = await freshDocument();
    const remove = installChunkRecovery(window, error => recoverChunkLoad(error, { reload, fullPage: false }));
    const event = Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: MISSING });
    window.dispatchEvent(event);
    remove();
    return event.defaultPrevented;
  };
  expect(await dispatch()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(reload).toHaveBeenCalledOnce();
  expect(await dispatch()).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).toHaveBeenCalledOnce();
  expect(JSON.parse(sessionStorage.getItem(RELOADS))).toHaveLength(1);
});

it('reloads when the entry script is missing, then shows a way to try again', async () => {
  for (const wait of [0, 5_000, 15_000]) {
    reload.mockClear();
    const { entryMissing } = bootDocument();
    entryMissing();
    entryMissing();
    expect(bootText()).toBe('Loading your games');
    await vi.advanceTimersByTimeAsync(wait);
    await vi.advanceTimersByTimeAsync(60_000 - wait);
    expect(reload).toHaveBeenCalledOnce();
  }
  reload.mockClear();
  bootDocument().entryMissing();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
  expect(bootText()).toBe('Let’s give it another go! Try again');
  expect(bootStamp()).toMatch(/^CZ-\w{4}-\w{4} \d\d:\d\dZ d54c3c1$/);
  const failure = kept().at(-1);
  document.querySelector('#boot button').click();
  expect(kept().at(-1)).toMatchObject({ status: 'retry', trace: failure.trace });
  expect(document.querySelector('#boot [role=progressbar]')).not.toBeNull();
  await vi.advanceTimersByTimeAsync(0);
  expect(reload).toHaveBeenCalledOnce();
});

it('shares one budget between the entry script and later files', async () => {
  bootDocument().entryMissing();
  bootDocument().entryMissing();
  expect((await freshDocument()).recoverChunkLoad(MISSING, { reload })).toBe(true);
  expect((await freshDocument()).recoverChunkLoad(MISSING, { reload })).toBe(false);
  bootDocument().entryMissing();
  expect(bootText()).toContain('Try again');
});

it('does not count files that the reload of the entry script cut off', async () => {
  const { recoverChunkLoad } = await freshDocument();
  bootDocument().entryMissing();
  expect(recoverChunkLoad(MISSING, { reload })).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).toHaveBeenCalledOnce();
  expect(JSON.parse(sessionStorage.getItem(RELOADS))).toHaveLength(1);
});

it('leaves a started app, images and an offline page alone', async () => {
  const { entryMissing, error } = bootDocument();
  error(document.createElement('img'));
  document.getElementById('root').innerHTML = '<main>Cozy Kids</main>';
  entryMissing();
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  bootDocument().entryMissing();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(bootText()).toContain('We need internet to play.');
  expect(reload).not.toHaveBeenCalled();
});

it('reloads for a missing entry stylesheet only once the page has settled', async () => {
  const { loaded } = bootDocument({ styles: '<link rel="stylesheet" href="/assets/index-old.css">' });
  expect(reload).not.toHaveBeenCalled();
  loaded();
  await vi.advanceTimersByTimeAsync(0);
  expect(reload).toHaveBeenCalledOnce();
  bootDocument().loaded();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).toHaveBeenCalledOnce();
});

it('reports an entry script that went missing once the app is back', async () => {
  bootDocument().entryMissing();
  vi.resetModules();
  const fresh = await import('./perf/perfClient.js');
  const emit = vi.spyOn(fresh.sender, 'emit');
  const { installChunkRecovery } = await import('./chunkRecovery.js');
  installChunkRecovery()();
  installChunkRecovery()();
  expect(emit).toHaveBeenCalledOnce();
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ stage: 'chunk', status: 'retry', error_class: 'chunk_load' }));
});

it.each(['a later file', 'the entry script'])('asks again for every preloaded file before reloading for %s, but not for ever', async (_, entry = _ === 'the entry script') => {
  const asked = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal('fetch', asked);
  const { entryMissing } = bootDocument({ styles: '<link rel="modulepreload" href="/assets/KidsArcade-old.js">' });
  if (entry) entryMissing();
  else (await freshDocument()).recoverChunkLoad(MISSING, { reload });
  await vi.advanceTimersByTimeAsync(3_999);
  expect(asked).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/assets\/KidsArcade-old\.js$/), { cache: 'no-cache' });
  expect(reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(reload).toHaveBeenCalledOnce();
});

it('shows a photo code for a page that did not open, tells Perf at once, and forgets it once told', async () => {
  fetch.mockResolvedValue({ ok: true });
  spendReloads();
  bootDocument().entryMissing();
  const [code] = /CZ-\w{4}-\w{4}/.exec(bootStamp());
  expect(fetch).toHaveBeenCalledOnce();
  const [url, options] = fetch.mock.calls[0];
  expect([url, options.credentials, options.headers]).toEqual([ENDPOINT, 'omit', { 'Content-Type': 'text/plain' }]);
  const { v, events: [event], ...more } = JSON.parse(options.body);
  expect([v, more]).toEqual([1, {}]);
  const { properties, required } = schema.LoadEvent;
  expect(Object.keys(properties)).toEqual(expect.arrayContaining(Object.keys(event)));
  expect(Object.keys(event)).toEqual(expect.arrayContaining(required));
  for (const [key, { pattern }] of Object.entries(properties)) if (pattern && event[key]) expect(event[key]).toMatch(new RegExp(pattern));
  // Exactly these: nothing about the person, the device or the address.
  expect(event).toEqual({
    v: 1, id: expect.any(String), at: Date.now(), app: 'commons', trace: expect.any(String), stage: 'chunk', status: 'error',
    error_class: 'chunk_load', surface: 'commons', build: BUILD, photo_code: code,
  });
  expect(decodePhotoCode(code)).toMatchObject({ ok: true, stage: 'chunk', errorClass: 'chunk_load', tracePrefix: event.trace.slice(0, 7) });
  await vi.advanceTimersByTimeAsync(0);
  expect(kept()).toEqual([]);
});

it('makes the same codes as the shared encoder', () => {
  for (const { stage, trace, code } of schema.photoCode.vectors.filter(each => each.stage === 'chunk')) {
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(bytes => { bytes.set(trace.match(/../g).map(pair => parseInt(pair, 16))); return bytes; });
    spendReloads();
    bootDocument().entryMissing();
    expect([stage, bootStamp()]).toEqual(['chunk', expect.stringContaining(code)]);
  }
  expect.assertions(1);
});

it.each([['with a retry to report', true], ['with none', false]])('tells Perf later what it could not tell at once, %s', async (_, missed) => {
  spendReloads();
  bootDocument().entryMissing();
  const [code] = /CZ-\w{4}-\w{4}/.exec(bootStamp());
  await vi.advanceTimersByTimeAsync(60_000);
  const [held] = kept();
  expect(held).toMatchObject({ photo_code: code, build: BUILD });
  // The tab was closed in between, which drops the retry but not the failure.
  sessionStorage.clear();
  if (missed) sessionStorage.setItem('cozy.boot.missed.v1', '1');
  vi.resetModules();
  const emit = vi.spyOn((await import('./perf/perfClient.js')).sender, 'emit');
  const { installChunkRecovery } = await import('./chunkRecovery.js');
  installChunkRecovery()();
  installChunkRecovery()();
  expect(emit.mock.calls.map(([event]) => event.status)).toEqual(missed ? ['error', 'retry'] : ['error']);
  expect(emit.mock.calls[0][0]).toEqual(held);
});

it('keeps a failed page of a person through an automated visit', async () => {
  spendReloads();
  bootDocument().entryMissing();
  await vi.advanceTimersByTimeAsync(60_000);
  const before = localStorage.getItem(FAILED);
  expect(kept()).toHaveLength(1);
  Object.defineProperty(navigator, 'webdriver', { configurable: true, value: true });
  try {
    (await freshDocument()).installChunkRecovery()();
    expect(localStorage.getItem(FAILED)).toBe(before);
  } finally {
    delete navigator.webdriver;
  }
  (await freshDocument()).installChunkRecovery()();
  expect(localStorage.getItem(FAILED)).toBeNull();
});

it('waits for another page where the policy allows no Perf address, and counts offline as offline', async () => {
  for (const pathname of ['/account', '/fridge', '/oauth/consent']) {
    expect(credentialPage(pathname)).toBe(true);
    spendReloads();
    bootDocument({ pathname }).entryMissing();
  }
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  bootDocument().entryMissing();
  expect(fetch).not.toHaveBeenCalled();
  expect(kept().map(event => event.error_class)).toEqual(['chunk_load', 'chunk_load', 'chunk_load', 'offline']);
  expect(decodePhotoCode(/CZ-\w{4}-\w{4}/.exec(bootStamp())[0])).toMatchObject({ errorClass: 'offline' });
});

it('shows and tells a failure even when storage is refused', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  bootDocument().entryMissing();
  expect(bootStamp()).toMatch(/^CZ-/);
  expect(fetch).toHaveBeenCalledOnce();
});

const STYLES = '<link rel="stylesheet" href="/assets/index-old.css">';
const startApp = () => { document.getElementById('root').innerHTML = '<main>Cozy Kids</main>'; };

it('covers an app without its styles until the reload, and reports it without a code when the reloads run out', async () => {
  const { loaded } = bootDocument({ styles: STYLES });
  startApp();
  loaded();
  expect(document.querySelector('body > [role="status"]')).toHaveTextContent('Loading your games');
  expect(document.getElementById('root').inert).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(reload).toHaveBeenCalledOnce();

  spendReloads();
  const last = bootDocument({ styles: STYLES });
  startApp();
  last.loaded();
  expect(document.querySelector('body > [role="status"]')).toBeNull();
  expect(kept()).toHaveLength(1);
  expect(kept()[0]).toMatchObject({ status: 'error', error_class: 'chunk_load' });
  expect(kept()[0].photo_code).toBeUndefined();
});

it('reloads once when a later file and the stylesheet are both missing', async () => {
  const { loaded } = bootDocument({ styles: STYLES });
  startApp();
  const { recoverChunkLoad } = await freshDocument();
  expect(recoverChunkLoad(MISSING, { reload })).toBe(true);
  loaded();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).toHaveBeenCalledOnce();
  expect(JSON.parse(sessionStorage.getItem(RELOADS))).toHaveLength(1);
});

it('judges only the stylesheets of this site', async () => {
  const { loaded } = bootDocument({ styles: '<link rel="stylesheet" href="https://fonts.test/assets/a.css"><link rel="stylesheet" href="/theme.css">' });
  loaded();
  const unreadable = bootDocument({ styles: STYLES });
  Object.defineProperty(document.querySelector('link[rel="stylesheet"]'), 'sheet', { value: { get cssRules() { throw new DOMException('', 'SecurityError'); } } });
  unreadable.loaded();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
});

it('never reloads for an optional file, and still does for another with the same words', async () => {
  const { installChunkRecovery, recoverChunkLoad } = await freshDocument();
  const { optionalImport } = await import('./optionalImport.js');
  const remove = installChunkRecovery(window, error => recoverChunkLoad(error, { reload, fullPage: false }));
  // As Vite does: the event first, then the same error to whoever asked.
  const vite = async () => {
    const error = new Error(MISSING.message);
    window.dispatchEvent(Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: error }));
    throw error;
  };
  await expect(optionalImport(vite)).rejects.toThrow('dynamically imported');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(RELOADS)).toBeNull();
  await expect(vite()).rejects.toThrow('dynamically imported');
  await vi.advanceTimersByTimeAsync(1);
  expect(reload).toHaveBeenCalledOnce();
  remove();
});

it('never reloads a page that someone has gone to since', async () => {
  sessionStorage.setItem(RELOADS, JSON.stringify([Date.now()]));
  window.history.replaceState(null, '', '/arcade/kids');
  const { recoverChunkLoad } = await freshDocument();
  expect(recoverChunkLoad(MISSING, { reload })).toBe(true);
  await vi.advanceTimersByTimeAsync(4_000);
  window.history.pushState(null, '', '/arcade');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
  expect(window.cozyReloading).toBe(false);
  // The new page may still recover on its own.
  expect(recoverChunkLoad(MISSING, { reload })).toBe(true);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(reload).toHaveBeenCalledOnce();
});

it('gives a part of a working page no later reload, and none once the page is in use', async () => {
  // The reload at once still waits for the files it asks for again.
  let answer;
  fetch.mockImplementation(() => new Promise(resolve => { answer = () => resolve(new Response('')); }));
  document.head.innerHTML = '<link rel="modulepreload" href="/assets/ProjectsMenuPanel-old.js">';
  document.body.innerHTML = '<input>';
  const { recoverChunkLoad } = await freshDocument();
  expect(recoverChunkLoad(MISSING, { reload, fullPage: false })).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  document.querySelector('input').dispatchEvent(new Event('input', { bubbles: true }));
  answer();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
  expect(recoverChunkLoad(MISSING, { reload, fullPage: false })).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
});

it('keeps a reload that the whole page waits for when someone taps the loading screen', async () => {
  const { recoverChunkLoad } = await freshDocument();
  recoverChunkLoad(MISSING, { reload, fullPage: false });
  recoverChunkLoad(MISSING, { reload });
  window.dispatchEvent(new Event('pointerdown'));
  await vi.advanceTimersByTimeAsync(0);
  expect(reload).toHaveBeenCalledOnce();
});

const offline = () => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);

it.each(['/arcade/kids', '/dice'])('opens %s by itself when the network is back, and keeps the report', async pathname => {
  const network = offline();
  const { entryMissing, on } = bootDocument({ pathname });
  entryMissing();
  const [failure] = kept();
  on.visibilitychange();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
  network.mockReturnValue(true);
  on.online();
  on.visibilitychange();
  await vi.advanceTimersByTimeAsync(0);
  expect(reload).toHaveBeenCalledOnce();
  expect(kept()).toEqual([failure]);
  expect(sessionStorage.getItem(RELOADS)).toBeNull();
});

it('keeps the code of any other failure on the screen when the app is opened again', async () => {
  spendReloads();
  const { entryMissing, on } = bootDocument();
  entryMissing();
  const stamp = bootStamp();
  on.visibilitychange?.();
  on.online?.();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
  expect(bootStamp()).toBe(stamp);
});

it('shows a way to try again when the network goes before the reload', async () => {
  sessionStorage.setItem(RELOADS, JSON.stringify([Date.now()]));
  bootDocument().entryMissing();
  await vi.advanceTimersByTimeAsync(4_000);
  offline();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reload).not.toHaveBeenCalled();
  expect(bootText()).toContain('We need internet to play.');
  expect(kept()).toMatchObject([{ error_class: 'offline', photo_code: expect.stringMatching(/^CZ-/) }]);
});

it.each(['/arcade/kids', '/dice'])('never waits for ever on %s when a reload does not go', async pathname => {
  bootDocument({ pathname }).entryMissing();
  await vi.advanceTimersByTimeAsync(19_999);
  expect(reload).toHaveBeenCalledOnce();
  expect(bootText()).not.toContain('Try again');
  await vi.advanceTimersByTimeAsync(1);
  expect(bootText()).toContain('Try again');
  const [{ photo_code: code }] = kept();
  const shown = () => (pathname === '/dice' ? document.querySelector('#boot small').textContent : bootStamp());
  expect(shown()).toContain(code);
  // Trying again by hand may also go nowhere. The same code comes back.
  document.querySelector('#boot button').click();
  expect(bootText()).not.toContain('Try again');
  await vi.advanceTimersByTimeAsync(20_000);
  expect(reload).toHaveBeenCalledTimes(2);
  expect(shown()).toContain(code);
});

it('gives the app back when the reload for its styles does not go', async () => {
  const { loaded } = bootDocument({ styles: STYLES });
  startApp();
  loaded();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(document.querySelector('body > [role="status"]')).toBeNull();
  expect(document.getElementById('root').inert).toBe(false);
  expect(window.cozyReloading).toBe(false);
  expect(kept()).toHaveLength(1);
});

it('asks again for the entry script and stylesheets of this site too', () => {
  const asked = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal('fetch', asked);
  const { entryMissing } = bootDocument({
    styles: `${STYLES}<link rel="modulepreload" href="/assets/react-old.js"><link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="https://fonts.test/assets/a.css"><script type="module" src="/assets/index-old.js"></script>`,
  });
  entryMissing();
  vi.advanceTimersByTime(0);
  expect(asked.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/assets/index-old.css', '/assets/react-old.js', '/assets/index-old.js']);
});

it('stays on a page whose network went before the reload, and can recover later', async () => {
  sessionStorage.setItem(RELOADS, JSON.stringify([Date.now()]));
  const { recoverChunkLoad } = await freshDocument();
  expect(recoverChunkLoad(MISSING, { reload })).toBe(true);
  const network = offline();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
  network.mockReturnValue(true);
  expect(recoverChunkLoad(MISSING, { reload })).toBe(true);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(reload).toHaveBeenCalledOnce();
});

it('can recover again on a page that its reload did not leave', async () => {
  const { recoverChunkLoad } = await freshDocument();
  recoverChunkLoad(MISSING, { reload });
  await vi.advanceTimersByTimeAsync(9_999);
  expect(window.cozyReloading).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(window.cozyReloading).toBe(false);
  recoverChunkLoad(MISSING, { reload });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reload).toHaveBeenCalledTimes(2);
});
