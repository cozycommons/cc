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
    const html = shell();
    const match = html.match(/<script>\s*([\s\S]*?)<\/script>/);
    expect(match).toBeTruthy();
    expect(() => new Function(match[1])).not.toThrow();
  });

  it('checks OPFS DLC presence quickly without walking bo1-game or importing STFS extractors', async () => {
    const visited = [];
    const directory = async (path) => {
      visited.push(path);
      return {
        async *entries() {
          yield ['pack1', { kind: 'file' }];
        },
      };
    };
    const gameSource = { textContent: '' };
    const code = shellSlice('var storageRefreshed = false;', 'async function refreshStorage()');
    const run = new Function(
      'directory', 'contentDir', 'dlcDir', 'form', '$', 'opfsGame',
      `let opfsDlc = 0; ${code}; return checkOpfsDlcQuick().then(() => ({ opfsDlc, text: $('game-source').textContent }));`,
    );
    const result = await run(
      directory, 'bo1-content', 'dlc',
      { elements: { web_game_url: { value: '/arcade/bo1/fridge/game/' } } },
      () => gameSource, { xex: false },
    );
    expect(visited).toEqual(['bo1-content/dlc']);
    expect(result.opfsDlc).toBe(1);
    expect(result.text).toContain('/arcade/bo1/fridge/game/');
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

  it('starts js preload, shader pack seed, and match module preloads at page load on Fridge autostart', () => {
    const tail = shellSlice('form.addEventListener(\'submit\'', '})();');
    expect(tail).toContain('startWasmPrecompile(');
    expect(tail).toContain('startJsPreload(');
    expect(tail).toContain('startShaderPackSeed(');
    expect(tail).toContain('preloadMatchModules()');
    expect(tail).toContain('useQuickStorage ? checkOpfsDlcQuick() : refreshStorage()');
  });

  it('waits for the first real presented frame at 50ms cadence instead of 30 frames at 250ms', async () => {
    const code = shellSlice('function waitForFirstFrame()', 'function openDeferredZombiesScore');
    expect(shell()).not.toContain('_rex_webgpu_presented_frames() > 30');
    let frames = 0;
    const mod = { _rex_webgpu_presented_frames: () => frames };
    const timers = [];
    const run = new Function(
      'window', 'Module', 'crashed', 'setTimeout',
      `${code}; return waitForFirstFrame();`,
    );
    let done = false;
    const promise = run({ Module: mod }, mod, false, (fn, ms) => { timers.push({ fn, ms }); });
    promise.then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(50);
    frames = 1;
    timers[0].fn();
    await promise;
    expect(done).toBe(true);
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

  it('keeps the keyboard on the question whether to carry on until it is answered', async () => {
    document.body.innerHTML = '<div id="hud"></div><button id="toggle"></button><canvas id="canvas" tabindex="0"></canvas><div id="carry" hidden><h2 id="carry-title"></h2><button id="carry-on"></button><button id="carry-new"></button></div>';
    const $ = (id) => document.getElementById(id);
    const { setDrawer, askToCarryOn } = new Function(
      '$', 'hud', 'toggle', 'canvas', 'started', 'storageRefreshed',
      `${shellSlice('function setDrawer(open)', 'function formatBytes(bytes)')}; ${shellSlice('function askToCarryOn(kept)', 'async function findCarryOn()')}; return { setDrawer, askToCarryOn };`,
    )($, $('hud'), $('toggle'), $('canvas'), true, true);
    const answer = askToCarryOn({ round: 14 });
    setDrawer(false);
    expect([$('carry-title').textContent, document.activeElement.id]).toEqual(['Round 14', 'carry-on']);
    $('carry-on').click();
    expect(await answer).toBe(true);
    expect([$('carry').hidden, document.activeElement.id]).toEqual([true, 'canvas']);
    sessionStorage.setItem('cozy-bo1-carry', '1');
    expect(await askToCarryOn({ round: 14 })).toBe(true);
    expect([$('carry').hidden, sessionStorage.getItem('cozy-bo1-carry'), await askToCarryOn(null)]).toEqual([true, null, false]);
    document.body.innerHTML = '';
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
