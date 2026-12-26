import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const shellPath = resolve(process.cwd(), '../backend/arcade/bo1_web/cozy_bo1_shell.html');
const shell = () => readFileSync(shellPath, 'utf8');
const shellSlice = (from, to) => {
  const text = shell();
  const start = text.indexOf(from);
  const end = to ? text.indexOf(to, start) : text.length;
  if (start < 0 || end < 0) throw new Error(`missing shell slice: ${from} .. ${to}`);
  return text.slice(start, end);
};

describe('Black Ops shell boot', () => {
  it('parses the inline script cleanly with no syntax errors', () => {
    const script = new DOMParser().parseFromString(shell(), 'text/html').querySelector('script:not([src])');
    expect(script.textContent).toContain('startMatch');
    expect(() => new Function(script.textContent)).not.toThrow();
  });

  it('reports what the engine build can measure, and null for the rest', () => {
    const code = shellSlice('var zombiesModule = null;', 'var precompiledWasmUrl');
    const perfOf = (Module) => {
      const window = { Module, addEventListener() {} };
      new Function('window', 'Module', 'shaderStat', 'bootFirstFrameMs', 'wasmFetchMs', 'wasmCompileMs', 'pageStartMs', code)(window, Module, () => null, 900, 10, 20, 0);
      return window.__cozyPerf;
    };
    const old = perfOf({ _rex_webgpu_presented_frames: () => 500, _rex_webgpu_perf_stat: (i) => [120.04, 80, 60, 21.5, 8.333, 400][i] });
    expect(old).toMatchObject({ ready: true, avgFps: 120, avgMs: 8.33, onePctLowFps: 80, pointOnePctLowFps: null, p50Ms: null });
    expect(old).toMatchObject({ viewangles: null, position: null, alive: null, health: { session: null, gpu: null, io: null } });

    const perf = perfOf({ _rex_bo1_mouse_stat: (i) => [0, 0, 90, -5][i], _rex_bo1_probe: (i) => (i === 1 ? -1 : i), _rex_webgpu_health: () => 0, _rex_web_io_stat: () => 1 });
    expect(perf.viewangles).toEqual([-5, 90]);
    expect(perf.snapshot().health).toEqual({ session: [0, null, 2, 3, 4, 5], gpu: [0, 0, 0, 0], io: [1, 1, 1, 1, 1] });
    expect(perfOf(undefined)).toMatchObject({ ready: false, frames: 0, avgFps: 0, errors: [] });
  });

  it('deduplicates bo1zm.js preloads and resets the cache on failure so retries work', async () => {
    const calls = [];
    let fail = true;
    const fetchFridgeAsset = vi.fn(async (url) => {
      calls.push(url);
      if (fail) { fail = false; throw new Error('transient'); }
      return { text: async () => 'console.log("ok");' };
    });
    const marks = [];
    const code = shellSlice('var preloadedJsUrl = null;', 'var shaderSeedKey = null;');
    const startJsPreload = new Function(
      'fetchFridgeAsset', 'bootMark',
      `${code}; return startJsPreload;`,
    )(fetchFridgeAsset, (...args) => marks.push(args));

    await expect(startJsPreload('/arcade/bo1/fridge/bin/web/bo1zm.js', 'bo1zm.js')).rejects.toThrow('transient');
    const p1 = startJsPreload('/arcade/bo1/fridge/bin/web/bo1zm.js', 'bo1zm.js');
    const p2 = startJsPreload('/arcade/bo1/fridge/bin/web/bo1zm.js', 'bo1zm.js');
    expect(p1).toBe(p2);
    expect(await p1).toBe('console.log("ok");');
    expect(calls).toHaveLength(2);
    expect(marks).toEqual([['js', 'bo1zm.js']]);
  });

  it('stops fetching the map after a crash and does not start again', async () => {
    const signals = [];
    const page = new Function('partsModulePromise', `
      var crashed = false, fridgeToken = 't', params = new URLSearchParams('skip_intro=1');
      var field = { value: '/arcade/bo1/fridge/game/' };
      var form = { elements: { web_game_url: field, web_update_url: { value: '' } } };
      var isSoloZombiesLaunch = () => true, isSameOriginFridgeUrl = () => true, packMap = () => 'zombie_theater', bootMark = () => {};
      ${shellSlice('var soloPrefetchStop = null;', '// A crashed game cannot go on.').split('var crashed = false;')[0]}
      return { start: startSoloFilePrefetch, crash() { crashed = true; stopSoloFilePrefetch(); } };
    `)(Promise.resolve({ prefetchSoloParts: async (_, signal) => { signals.push(signal); } }));
    page.start();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    page.crash();
    expect(signals[0].aborted).toBe(true);
    page.start();
    await new Promise((done) => setTimeout(done));
    expect(signals).toHaveLength(1);
    expect(shellSlice('function showStopped(', 'stopBootSplash')).toContain('stopSoloFilePrefetch();');
  });

  it('starts js preload, shader pack seed, and match module preloads at page load on Fridge autostart', () => {
    const tail = shellSlice('form.addEventListener(\'submit\'', '})();');
    expect(tail).toContain('startWasmPrecompile(');
    expect(tail).toContain('startJsPreload(');
    expect(tail).toContain('startShaderPackSeed(');
    expect(tail).toContain('preloadMatchModules()');
  });

  it.each([
    ['mode=zm&match=host&players=1', 31],
    ['mode=zm&match=host&players=1&friends=1', 31],
    ['mode=zm&match=host&players=2', 31],
    ['mode=mp&match=host&players=1', 31],
    ['mode=mp&match=classes&players=1', 31],
  ])('starts the match of %s after %i frames', async (query, needed) => {
    const wait = shellSlice('await waitForFrames(', ';').replace('await ', 'return ');
    const code = shellSlice('function isSoloZombiesLaunch()', 'function preloadMatchModules()') + shellSlice('function waitForFrames(count)', 'function openDeferredZombiesScore');
    let frames = 0;
    const mod = { _rex_webgpu_presented_frames: () => frames };
    const timers = [];
    let done = false;
    const promise = new Function('params', 'window', 'Module', 'crashed', 'setTimeout', `${code}; ${wait};`)(
      new URLSearchParams(query), { Module: mod }, mod, false, (fn, ms) => { timers.push({ fn, ms }); },
    );
    promise.then(() => { done = true; });
    const look = async () => { timers.shift().fn(); await Promise.resolve(); };
    expect(timers[0].ms).toBe(50);
    frames = needed - 1;
    await look();
    expect(done).toBe(false);
    frames = needed;
    await look();
    expect(done).toBe(true);
  });

  it('gives up on a game that draws nothing for three minutes, unless Fridge is still thawing files', async () => {
    const code = shellSlice('function waitForFrames(count)', 'function openDeferredZombiesScore');
    const play = async (thawed) => {
      let now = 0;
      let look = null;
      const wait = new Function('window', 'performance', 'crashed', 'setTimeout', `${code}; thawedAt = ${thawed}; return waitForFrames(31);`)(
        {}, { now: () => now }, false, (fn) => { look = fn; },
      );
      now = 180001;
      look();
      return Promise.race([wait, Promise.resolve('waiting')]);
    };
    expect(await play('-Infinity')).toBe(false);
    expect(await play('100000')).toBe('waiting');
  });

  it('keeps the menu inside the stage, so that it shows in fullscreen', () => {
    const page = new DOMParser().parseFromString(shell(), 'text/html');
    const names = [...page.querySelectorAll('#stage #paused button')].map((button) => button.textContent);
    expect(names).toEqual(['Resume carnage', 'Fullscreen', 'Mute', 'Back to the lobby']);
  });

  it('copies the room link of the site, not of the API', () => {
    const code = shellSlice('function lobbyUrl()', "if (!fridgeToken && params.get('autostart')");
    const link = (host, query) => new Function('window', 'params', `${code}; return lobbyUrl();`)({ location: { hostname: host } }, new URLSearchParams(query));
    expect(link('api.example.test', 'room=mp-a1b2c3&mode=mp')).toBe('https://example.test/arcade/bo1/mp-a1b2c3');
    expect(link('api.example.test', 'room=zm-a1b2c3&mode=zm&match=host&players=1')).toBe('https://example.test/arcade/bo1');
    expect(shell()).toContain('navigator.clipboard.writeText(lobbyUrl())');
  });

  it('does not block solo Zombies map launch while results modules finish loading', async () => {
    const code = shellSlice('function openDeferredZombiesScore', 'async function startMatch()');
    let resolveModules;
    const pending = new Promise((resolve) => { resolveModules = resolve; });
    const checked = vi.fn();
    const kept = vi.fn();
    const listeners = [];
    const openDeferred = new Function(
      'profileToken', 'params', 'window', 'appendLog',
      `${code}; return openDeferredZombiesScore;`,
    )('wp.tok', new URLSearchParams('room=zm-1'), { addEventListener: (e, fn) => listeners.push([e, fn]) }, () => {});

    const score = openDeferred(pending, {}, { solo: true, map: 'zombie_theater' }, () => {});
    expect(score.showing()).toBe(false);
    expect(score.pressed()).toBe(false);
    score.check();
    expect(checked).not.toHaveBeenCalled();

    resolveModules([
      { openScore: () => ({ check: checked, keep: kept, showing: () => true, pressed: () => false, waitingToSpawn: () => false, leave() {}, next() {}, wait() {}, close() {}, hold() {} }) },
      { createMatches: () => ({}) },
      { createAfterMatch: () => ({}) },
    ]);
    await pending;
    await Promise.resolve();
    score.check();
    expect(checked).toHaveBeenCalledTimes(1);
    expect(score.showing()).toBe(true);
    expect(listeners).toEqual([['pagehide', kept]]);
  });

  it.each([
    ['fetching bo1zm.js + compiling wasm', 'Loading the game'],
    ['thawing bo1zm.js (2)', 'Your Cozy Fridge is getting the game ready'],
    ['retrying bo1zm.wasm (1)', 'The connection is slow. Trying again'],
  ])('says "%s" in plain words on the loading screen', (status, shown) => {
    const splashText = new Function(`${shellSlice('function splashText(text)', 'var splashRaf = 0;')}; return splashText;`)();
    expect(splashText(status)).toBe(shown);
  });

  it('dispatches a clean Space keydown/keyup pulse only when collapsed and no input or after-panel is active', async () => {
    const code = shellSlice('function pressSkipKey()', 'async function startMatch()');
    const events = [];
    const win = { dispatchEvent: (ev) => events.push([ev.type, ev.code]) };
    const doc = { activeElement: { tagName: 'CANVAS' }, querySelector: () => null };
    const hud = { classList: { contains: () => true } };
    const timers = [];
    const make = (over = {}) => new Function(
      'crashed', 'document', 'hud', 'controls', 'window', 'KeyboardEvent', 'setTimeout',
      `${code}; return pressSkipKey;`,
    )(
      over.crashed ?? false,
      over.doc ?? doc,
      over.hud ?? hud,
      over.keys ? { get: () => ({ keys: over.keys }) } : null,
      win,
      class FakeKey { constructor(type, opts) { this.type = type; this.code = opts.code; } },
      (fn, ms) => timers.push([fn, ms]),
    );

    const p = make()();
    expect(events).toEqual([['keydown', 'Space']]);
    expect(timers[0][1]).toBe(80);
    timers[0][0]();
    await p;
    expect(events).toEqual([['keydown', 'Space'], ['keyup', 'Space']]);

    events.length = 0;
    await make({ doc: { activeElement: { tagName: 'INPUT' }, querySelector: () => null } })();
    await make({ hud: { classList: { contains: () => false } } })();
    await make({ doc: { activeElement: { tagName: 'CANVAS' }, querySelector: () => ({}) } })();
    expect(events).toEqual([]);
    make({ keys: { Space: 'KeyJ' } })();
    expect(events).toEqual([['keydown', 'KeyJ']]);
  });
});
