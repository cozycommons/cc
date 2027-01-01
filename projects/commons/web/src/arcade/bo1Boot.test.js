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
  it('leaves prewarm depth to the engine unless the URL specifies it', () => {
    const page = new DOMParser().parseFromString(shell(), 'text/html');
    const build = new Function('document', 'params', 'fridgeToken', 'isSoloZombiesLaunch', 'packMap', `
      ${shellSlice('var fields =', 'var status =')}
      ${shellSlice('function buildArguments()', 'function haveGame()')}
      return buildArguments();
    `);
    const depth = (query) => build(page, new URLSearchParams(query), '', () => false, () => '')
      .filter(arg => arg.startsWith('--webgpu_prewarm_in_flight='));
    expect(depth('webgpu_prewarm_in_flight=9')).toEqual(['--webgpu_prewarm_in_flight=9']);
    expect(depth('')).toEqual([]);
  });

  it('parses the inline script cleanly with no syntax errors', () => {
    const script = new DOMParser().parseFromString(shell(), 'text/html').querySelector('script:not([src])');
    expect(script.textContent).toContain('startMatch');
    expect(() => new Function(script.textContent)).not.toThrow();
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

  describe('shader packs', () => {
    const pack = (magic) => { const data = new Uint8Array(64); new DataView(data.buffer).setUint32(0, magic, true); data[4] = 1; return data; };
    const magicOf = (url) => (url.includes('pipeline-pack') ? 0x31505352 : 0x31435352);
    const ok = (url) => ({ ok: true, status: 200, headers: new Headers(), body: { data: pack(magicOf(url)) } });
    const status = (code, headers = {}) => ({ ok: false, status: code, headers: new Headers(headers), body: null });

    // Runs the page's own staging code on a made-up clock. `answer` gives the reply to the nth request of a pack.
    async function seed(answer, { stopAt = Infinity, opfsMs = 0 } = {}) {
      const files = new Map();
      const waits = [];
      const log = [];
      const asked = [];
      const marks = {};
      let now = 0;
      let timers = [];
      const later = (done, ms) => { const timer = { done, at: now + ms }; timers.push(timer); return timer; };
      const cancel = (timer) => { timers = timers.filter((one) => one !== timer); };
      const dir = {
        getDirectoryHandle: async () => dir,
        removeEntry: async (name) => { files.delete(name); },
        getFileHandle: async (name, options) => {
          if (!files.has(name) && !options?.create) throw new Error('missing');
          if (!files.has(name)) files.set(name, new Uint8Array(0));
          return { createWritable: async () => ({ write: (data) => files.set(name, data) }), getFile: async () => {
            const data = files.get(name);
            return { size: data.length, slice: (a, b) => ({ arrayBuffer: async () => data.slice(a, b).buffer }) };
          } };
        },
      };
      let entry;
      const nativeFetch = async (url, { signal }) => {
        if (signal.aborted) throw new Error('aborted');
        const nth = asked.filter((one) => one === url).length;
        asked.push(url);
        const reply = await answer(url, nth, entry);
        if (reply instanceof Error) throw reply;
        if (reply.body) {
          const { data, broken } = reply.body;
          reply.body = { pipeThrough: () => ({ pipeTo: async (out, options) => { if (options.signal !== signal) throw new Error('cannot be stopped'); if (broken) throw new TypeError('network error'); out.write(data); } }) };
        }
        return reply;
      };
      const start = new Function('packMap', 'fridgeToken', 'opfsRoot', 'shaderCacheDir', 'localStorage', 'shaderPackMarkerKey', 'shaderPackVersion', 'packMarks',
        'isSameOriginFridgeUrl', 'nativeFetch', 'DecompressionStream', 'appendLog', 'formatBytes', 'bootMark', 'performance', 'setTimeout', 'clearTimeout',
        `${shellSlice('var shaderSeedKey = null;', 'var matchModulePromise = null;')} return { start: startShaderPackSeed, marks: () => packMarks };`)(
        () => 'mp_nuked', 't', async () => { if (opfsMs) await new Promise((done) => { later(done, opfsMs); }); return dir; }, 'cache', { getItem: () => null, setItem: () => {}, removeItem: () => {} }, 'key', 'v8', null,
        () => true, nativeFetch, function DecompressionStream() {}, (line) => log.push(line), String, (stage) => { marks[stage] = now; },
        { now: () => now }, (done, ms) => { waits.push(ms); return later(done, ms); }, cancel,
      );
      entry = start.start('bo1mp', '/bin/');
      let over = false;
      entry.promise.then(() => { over = true; });
      later(() => entry.stop.abort(), stopAt);
      while (!over) {
        for (let i = 0; i < 40 && !over; i += 1) await Promise.resolve();
        if (over) break;
        timers.sort((a, b) => a.at - b.at);
        const next = timers.shift();
        now = next.at;
        next.done();
      }
      return { files: [...files.keys()].sort(), marked: Object.keys(start.marks() ?? {}).length, waits, log, asked, ended: marks.packs };
    }
    const all = ['seed-pack-common.bin', 'seed-pack-map.bin', 'seed-pipelines-mp_nuked.bin'];

    it('asks once for each pack when nothing goes wrong', async () => {
      expect(await seed(ok)).toMatchObject({ files: all, marked: 3, waits: [], asked: { length: 3 }, ended: 0 });
    });

    it.each([
      ['a busy Fridge', () => status(503)],
      ['a dropped connection', () => new TypeError('Failed to fetch')],
      ['a download that breaks off', (url) => ({ ...ok(url), body: { broken: true } })],
    ])('asks again after %s', async (_, first) => {
      const { files, marked, asked } = await seed((url, nth) => (nth === 0 ? first(url) : ok(url)));
      expect(files).toEqual(all);
      expect(marked).toBe(3);
      expect(asked).toHaveLength(6);
    });

    it('waits as long as Fridge asks, but gives up within 8 seconds', async () => {
      expect((await seed((url, nth) => (nth === 0 ? status(503, { 'Retry-After': '3' }) : ok(url)))).waits).toEqual([3000, 3000, 3000]);
      const down = await seed(() => status(503));
      expect(down).toMatchObject({ files: [], marked: 0, asked: { length: 15 }, ended: 7500 });
      expect(down.log).toHaveLength(3);
      expect((await seed(() => status(503), { opfsMs: 5000 })).ended).toBe(6500); // The 8 seconds count from the start.
      expect((await seed(() => status(503, { 'Retry-After': '60' }))).waits).toEqual([]);
    });

    it('does not ask again for a pack that is not there, or once the game stops waiting', async () => {
      expect(await seed(() => status(404))).toMatchObject({ files: [], waits: [], asked: { length: 3 } });
      const stopped = await seed((url, nth, entry) => { entry.stop.abort(); return new Error('aborted'); });
      expect(stopped).toMatchObject({ files: [], waits: [], asked: { length: 1 } });
      // Between two tries: it ends there and then, without waiting for the next one.
      expect(await seed(() => status(503), { stopAt: 2000 })).toMatchObject({ files: [], marked: 0, asked: { length: 9 }, ended: 2000 });
    });

    it('leaves no half a file when a broken download cannot be had again', async () => {
      const { files, marked } = await seed((url, nth) => (nth === 0 ? { ...ok(url), body: { broken: true } } : status(404)));
      expect(files).toEqual([]);
      expect(marked).toBe(0);
    });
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

  it('writes the log to the page only while it is open', () => {
    const page = new DOMParser().parseFromString(shell(), 'text/html');
    expect(page.getElementById('log').parentElement.tagName).toBe('DETAILS');
    let writes = 0;
    let layouts = 0;
    let shown = '';
    let onToggle = null;
    const logElement = {
      set textContent(text) { writes += 1; shown = text; },
      get scrollHeight() { layouts += 1; return 900; },
      scrollTop: 0,
    };
    const logDetails = { open: false, addEventListener: (type, listener) => { if (type === 'toggle') onToggle = listener; } };
    const appendLog = new Function('logElement', 'logDetails', '$', `var logLines = []; ${shellSlice('var cozyPattern', 'var saved = {};')}; return appendLog;`)(logElement, logDetails, () => null);
    for (let i = 0; i < 500; i += 1) appendLog(`line ${i}`);
    expect([writes, layouts]).toEqual([0, 0]);

    logDetails.open = true;
    onToggle();
    expect([writes, layouts, logElement.scrollTop]).toEqual([1, 1, 900]);
    expect(shown.split('\n')).toHaveLength(400);
    expect(shown.endsWith('line 499')).toBe(true);
    appendLog('while open');
    expect(writes).toBe(2);
    expect(shown.endsWith('while open')).toBe(true);

    logDetails.open = false;
    onToggle();
    appendLog('closed again');
    expect([writes, layouts]).toEqual([2, 2]);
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

  it('shows real byte and block progress alongside elapsed time on the loading splash when file plan totals are known', () => {
    const formatSplashLine = new Function(`${shellSlice('function splashText(text)', 'function stopBootSplash()')}; return formatSplashLine;`)();
    expect(formatSplashLine('fetching bo1mp.wasm', 7.4, { known: false })).toBe('Loading the game · 7 s');
    expect(formatSplashLine('fetching bo1mp.wasm', 12.8, {
      known: true,
      doneBytes: 120 * 1048576,
      totalBytes: 360 * 1048576,
      doneParts: 120,
      totalParts: 360,
    })).toBe('Loading the game · 120.0 / 360.0 MB (120/360 blocks) · 12 s');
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

  it('excludes match=classes and match=prestige from MP boot prefetch, and aborts boot and next-map prefetches on in-game', async () => {
    const runBootPrefetch = async (query) => {
      const calls = [];
      const page = new Function('partsModulePromise', 'params', `
        var crashed = false, fridgeToken = 't';
        var boot = { startedAt: 0 };
        var appendLog = () => {};
        var form = { elements: { web_game_url: { value: '/arcade/bo1/fridge/game/' }, web_update_url: { value: '' } } };
        var isSameOriginFridgeUrl = () => true, packMap = () => 'mp_nuked';
        ${shellSlice('function bootMark(stage, detail)', 'var precompiledWasmUrl = null;')}
        ${shellSlice('var soloPrefetchStop = null;', '// A crashed game cannot go on.').split('var crashed = false;')[0]}
        return { start: startSoloFilePrefetch, bootMark };
      `)(
        Promise.resolve({ prefetchMapParts: async (opts, signal) => { calls.push({ opts, signal }); } }),
        new URLSearchParams(query),
      );
      page.start();
      await new Promise((done) => setTimeout(done, 10));
      return { calls, bootMark: page.bootMark };
    };

    expect((await runBootPrefetch('mode=mp&match=classes&map=mp_nuked')).calls).toHaveLength(0);
    expect((await runBootPrefetch('mode=mp&match=prestige&map=mp_nuked')).calls).toHaveLength(0);

    const mpHost = await runBootPrefetch('mode=mp&match=host&map=mp_nuked');
    expect(mpHost.calls).toHaveLength(1);
    expect(mpHost.calls[0].opts.mode).toBe('mp');
    expect(mpHost.calls[0].signal.aborted).toBe(false);
    mpHost.bootMark('in-game', 'mp_nuked');
    expect(mpHost.calls[0].signal.aborted).toBe(true);

    expect(shellSlice('function showStopped(', 'stopBootSplash')).toContain('stopSoloFilePrefetch();');
    expect(shellSlice('function stopSoloFilePrefetch()', 'var crashed = false;')).toContain('nextPrefetchStop.abort()');
    expect(shellSlice('function resetStartState()', 'function stopLoading(')).toContain('stopSoloFilePrefetch();');
    expect(shellSlice('function startBootSplash()', 'function showBanner()')).toContain('splashProgress = { known: false');
    expect(shellSlice('var onModeChange =', 'async function start()')).toContain('bootMark: bootMark');
  });

  it('prevents overlapping prefetchMap calls from starting stale prefetches and reloads onModeChange without lobbyUrl', async () => {
    let resolveParts;
    const partsPromise = new Promise((resolve) => { resolveParts = resolve; });
    const startedMaps = [];
    const reloads = [];
    const assigns = [];
    let currentLobby = '';
    const page = new Function('partsModulePromise', 'nativeFetch', 'lobbyUrl', 'window', `
      var crashed = false, fridgeToken = 't', params = new URLSearchParams('mode=mp&match=host');
      var boot = { startedAt: 0 };
      var appendLog = () => {};
      var form = { elements: { web_game_url: { value: '/arcade/bo1/fridge/game/' }, web_update_url: { value: '' } } };
      var isSameOriginFridgeUrl = () => true, packMap = () => 'mp_nuked';
      ${shellSlice('function bootMark(stage, detail)', 'var precompiledWasmUrl = null;')}
      ${shellSlice('var soloPrefetchStop = null;', '// A crashed game cannot go on.').split('var crashed = false;')[0]}
      ${shellSlice('var prefetchMap = fridgeToken', 'await matches.runMatch(Module, match, {')}
      return { startSoloFilePrefetch, prefetchMap, onModeChange, bootMark };
    `)(
      partsPromise,
      () => Promise.resolve({ ok: true }),
      () => currentLobby,
      { location: { reload: () => reloads.push(true), assign: (url) => assigns.push(url) } },
    );

    page.startSoloFilePrefetch();
    page.prefetchMap('mp_firingrange');
    page.prefetchMap('mp_villa');
    resolveParts({
      prefetchMapParts: async (opts, signal) => {
        startedMaps.push({ map: opts.map, signal });
      },
    });
    await vi.waitFor(() => expect(startedMaps).toHaveLength(1));
    expect(startedMaps[0].map).toBe('mp_villa');
    expect(startedMaps[0].signal.aborted).toBe(false);

    page.bootMark('in-game', 'mp_villa');
    expect(startedMaps[0].signal.aborted).toBe(true);

    page.onModeChange();
    expect(reloads).toHaveLength(1);
    currentLobby = 'https://cozycommons.dev/arcade/bo1/mp-1';
    page.onModeChange();
    expect(assigns).toEqual(['https://cozycommons.dev/arcade/bo1/mp-1']);
  });
});
