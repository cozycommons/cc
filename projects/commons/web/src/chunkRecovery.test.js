import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const RELOADS = 'cozy.reloads.v1';
const MISSING = new Error('Failed to fetch dynamically imported module: /assets/old.js');
const bootScript = readFileSync(resolve(process.cwd(), 'public/assets/boot.js'), 'utf8');

let reload;
// What a reload gives the page: every module starts over, and only storage stays.
async function freshDocument() {
  delete window.cozyReloading;
  vi.resetModules();
  return import('./chunkRecovery.js');
}

// The entry script's own document, with its listeners handed back so that a test can fire them.
function bootDocument({ styles = '' } = {}) {
  delete window.cozyReloading;
  document.head.innerHTML = `<meta name="cozy-build" content="d54c3c16575291890d1af3bf2b4c17f03df530e9">${styles}`;
  document.body.innerHTML = '<div id="root"><p id="boot" role="status">Loading…</p></div>';
  const on = {};
  new Function('location', 'addEventListener', bootScript)({ reload }, (type, listener) => { on[type] = listener; });
  const entry = Object.assign(document.createElement('script'), { type: 'module' });
  return { entryMissing: () => on.error({ target: entry }), error: target => on.error({ target }), loaded: () => on.load() };
}
const bootText = () => document.getElementById('boot').textContent;

beforeEach(() => {
  vi.useFakeTimers();
  reload = vi.fn();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  sessionStorage.clear();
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
    const remove = installChunkRecovery(window, error => recoverChunkLoad(error, { reload, waits: false }));
    const event = Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: MISSING });
    window.dispatchEvent(event);
    remove();
    return event.defaultPrevented;
  };
  expect(await dispatch()).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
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
    expect(bootText()).toBe('Still loading…');
    await vi.advanceTimersByTimeAsync(wait);
    await vi.advanceTimersByTimeAsync(60_000 - wait);
    expect(reload).toHaveBeenCalledOnce();
  }
  reload.mockClear();
  bootDocument().entryMissing();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
  expect(bootText()).toMatch(/^This page did not open this time\.Try againPage files missing · \d\d:\d\d UTC · build d54c3c1$/);
  document.querySelector('#boot button').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(reload).toHaveBeenCalledOnce();
});

it('shares one budget between the entry script and later files', async () => {
  bootDocument().entryMissing();
  bootDocument().entryMissing();
  expect((await freshDocument()).recoverChunkLoad(MISSING, { reload })).toBe(true);
  expect((await freshDocument()).recoverChunkLoad(MISSING, { reload })).toBe(false);
  bootDocument().entryMissing();
  expect(bootText()).toContain('did not open');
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
  expect(bootText()).toContain('No internet right now.');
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
  try {
    const { entryMissing } = bootDocument({ styles: '<link rel="modulepreload" href="/assets/KidsArcade-old.js">' });
    if (entry) entryMissing();
    else (await freshDocument()).recoverChunkLoad(MISSING, { reload });
    await vi.advanceTimersByTimeAsync(3_999);
    expect(asked).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/assets\/KidsArcade-old\.js$/), { cache: 'no-cache' });
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
