import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MW2_BOT_PERSONA_NAMES, serializeMw2EngineAllClasses } from './mw2Loadout.js';

const shell = readFileSync(resolve(process.cwd(), '../backend/arcade/mw2_web/cozy_mw2_shell.html'), 'utf8');
const shellSlice = (from, to) => {
  const start = shell.indexOf(from);
  const end = shell.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`missing shell slice: ${from} .. ${to}`);
  return shell.slice(start, end);
};

const preloadPage = readFileSync(resolve(process.cwd(), '../backend/arcade/mw2_web/cozy_mw2_preload.html'), 'utf8');

const ORIGIN = 'https://api.example.test';
const TOKEN = 'mw2f.secret.sig';
const MIB = 1024 * 1024;

function memoryCache() {
  const entries = new Map();
  return {
    entries,
    match: async (key) => entries.get(key)?.clone(),
    put: async (key, response) => { entries.set(key, response); },
    delete: async (key) => entries.delete(key),
  };
}

function applyClasses(classes) {
  const commands = [];
  const engineLoadout = [];
  new Function('hashParams', 'queueConsoleCommand', 'feedCharStream', 'window', 'Module', 'appendLog', `
    ${shellSlice('var CLASS_ATTACHMENTS =', 'function parsedBotNames()')}
    applyAllCustomClasses();
  `)(
    new URLSearchParams({ classes }),
    (line) => commands.push(line),
    (_, csv) => engineLoadout.push(csv),
    { Module: {} },
    { _rex_mw2_loadout_char: () => {} },
    () => {},
  );
  return { commands, engineLoadout };
}

/** The shell's fetch and prefetch code against a fake Fridge and fake Cache API. */
function fridgeShell({ fetch, caches, ingame = () => false }) {
  const window = { location: { origin: ORIGIN } };
  return new Function('window', 'fridgeToken', 'nativeFetch', 'caches', 'form', 'setStatus', 'appendLog', 'readDvar', `
    var splashThawText = '';
    var crashed = false;
    var filePrefetch = { active: false, totalMb: 0, cachedMb: 0, fetchedMb: 0 };
    function resolvedMap() { return 'mp_rust'; }
    ${shellSlice('function isSameOriginFridgeUrl(rawUrl)', 'function deriveFridgeBinBase()')}
    ${shellSlice('var manifestPromises =', 'async function detectBotWarfare(')}
    ${shellSlice('var programCachePromise =', 'async function start()')}
    return { fetchFridgeAsset, startMw2FilePrefetch, filePrefetch };
  `)(
    window,
    TOKEN,
    fetch,
    caches,
    { elements: {
      web_game_url: { value: `${ORIGIN}/arcade/mw2/fridge/game/` },
      web_update_url: { value: `${ORIGIN}/arcade/mw2/fridge/update/` },
    } },
    () => {},
    () => {},
    () => (ingame() ? '1' : '0'),
  );
}

describe('Modern Warfare 2 shell', () => {
  it('sets all five Lobby classes and keeps the engine from replacing the first one', () => {
    const all = serializeMw2EngineAllClasses({ activeClassIndex: 2 });
    const { commands, engineLoadout } = applyClasses(all);
    expect(commands).toHaveLength(5 * 16);
    expect(commands.filter((line) => line.startsWith('setPlayerData customClasses 2 '))).toEqual([
      'inUse 1',
      'name "SMG Rush"',
      'weaponSetups 0 weapon ump45',
      'weaponSetups 0 attachment 0 silencer',
      'weaponSetups 0 attachment 1 none',
      'weaponSetups 0 camo blue_tiger',
      'weaponSetups 1 weapon glock',
      'weaponSetups 1 attachment 0 akimbo',
      'weaponSetups 1 attachment 1 none',
      'weaponSetups 1 camo none',
      'perks 0 semtex_mp',
      'perks 1 specialty_marathon',
      'perks 2 specialty_lightweight',
      'perks 3 specialty_heartbreaker',
      'perks 4 specialty_combathigh',
      'specialGrenade concussion_grenade',
    ].map((field) => `setPlayerData customClasses 2 ${field}`));
    expect(engineLoadout).toEqual([all.split(';')[0]]);
  });

  it('drops a class with any field that is not on the engine allowlist, and keeps the others in their slots', () => {
    const entries = serializeMw2EngineAllClasses(null).split(';');
    const edit = (index, value) => entries[0].split(',').map((field, i) => (i === index ? value : field)).join(',');
    const bad = [
      edit(0, 'A" quit'), edit(0, 'A\nquit'), edit(0, ''), edit(0, 'SixteenCharsLong'),
      ...Array.from({ length: 18 }, (_, i) => edit(i + 1, 'none quit')),
      edit(1, 'spas12'), edit(5, 'masada'), edit(18, '11'), edit(1, 'constructor'),
      `${entries[0]},quit`, entries[0].split(',').slice(0, 18).join(','),
    ];
    for (const entry of bad) {
      const { commands, engineLoadout } = applyClasses([entry, entries[1]].join(';'));
      expect(commands).toHaveLength(16);
      expect(commands.every((line) => line.startsWith('setPlayerData customClasses 1 '))).toBe(true);
      expect(engineLoadout).toEqual([]);
    }
    expect(applyClasses('').commands).toEqual([]);
    expect(applyClasses([...entries, entries[0]].join(';')).commands).toHaveLength(5 * 16);
  });

  it('reuses the stored engine on a 304 and reports live bytes when it downloads', async () => {
    const program = memoryCache();
    const requests = [];
    const fetch = vi.fn(async (url, { headers }) => {
      requests.push({ url, headers });
      if (headers['If-None-Match'] === '"v1"') return new Response(null, { status: 304 });
      return new Response('wasm-bytes', { headers: { ETag: '"v1"', 'Content-Length': '10', 'Content-Type': 'application/wasm' } });
    });
    const { fetchFridgeAsset } = fridgeShell({ fetch, caches: { open: async () => program } });
    const url = `${ORIGIN}/arcade/mw2/fridge/bin/web/mw2mp.wasm`;

    const progress = [];
    const first = await fetchFridgeAsset(url, 'mw2mp.wasm', (...args) => progress.push(args));
    expect(first.headers.get('Content-Type')).toBe('application/wasm');
    expect(await first.text()).toBe('wasm-bytes');
    expect(progress.at(0)).toEqual([0, 10, false]);
    expect(progress.at(-1)).toEqual([10, 10, false]);
    expect([...program.entries.keys()]).toEqual([url]);

    const again = [];
    const second = await fetchFridgeAsset(url, 'mw2mp.wasm', (...args) => again.push(args));
    expect(await second.text()).toBe('wasm-bytes');
    expect(requests[1].headers['If-None-Match']).toBe('"v1"');
    expect(again).toEqual([[10, 10, true]]);

    await expect(fetchFridgeAsset('https://evil.test/arcade/mw2/fridge/bin/web/mw2mp.wasm', 'x')).rejects.toThrow(/cross-origin/);
    await fetchFridgeAsset(`${ORIGIN}/arcade/mw2/fridge/game/manifest.json`, 'manifest.json');
    expect(program.entries.size).toBe(1);
  });

  const manifests = {
    game: [
      { path: 'default_mp.xex', size: MIB + 5, sha256: 'xex' },
      { path: 'mp_rust.ff', size: 3 * MIB, sha256: 'rust' },
      { path: 'mp_terminal.ff', size: MIB, sha256: 'terminal' },
      { path: 'mods/bot_warfare/common_mp.ff', size: MIB, sha256: 'mod' },
      { path: 'mods/bot_warfare/maps/mp/bots/_bot.gsc', size: 9, sha256: 'bots/gsc' },
      { path: 'mods/other/common_mp.ff', size: MIB, sha256: 'other' },
      { path: 'ui_mp.ff', size: MIB, sha256: '' },
    ],
    update: [{ path: 'patch_mp.ff', size: 7, sha256: 'patch' }],
  };
  const rangeServer = (ranges, { short = '' } = {}) => async (url, { headers, signal }) => {
    const area = /fridge\/(\w+)\//.exec(url)[1];
    if (url.endsWith('manifest.json')) return Response.json({ files: manifests[area] });
    signal.throwIfAborted();
    const file = manifests[area].find((f) => url.endsWith(`/${f.path}`));
    const [start, end] = headers.Range.match(/\d+/g).map(Number);
    ranges.push({ file: file.path, start, end, token: headers['X-Cozy-Fridge-Token'] });
    const length = end - start + 1 - (file.path === short ? 1 : 0);
    return new Response(new Uint8Array(length), { status: 206, headers: { ETag: `"${file.sha256}"` } });
  };

  it('prefetches the missing 1 MiB blocks under the keys that the engine reads', async () => {
    const blocks = memoryCache();
    const key = (sha, start, length) => `https://bo1-range-cache.local/${sha}/${start}-${length}`;
    await blocks.put(key('rust', MIB, MIB), new Response('stored'));
    const ranges = [];
    const page = fridgeShell({ fetch: rangeServer(ranges, { short: 'patch_mp.ff' }), caches: { open: async () => blocks } });
    await page.startMw2FilePrefetch();

    // The short patch_mp.ff answer is not stored: the engine would read it as a whole block.
    expect([...blocks.entries.keys()].sort()).toEqual([
      key('rust', 0, MIB), key('rust', MIB, MIB), key('rust', 2 * MIB, MIB), key('xex', 0, MIB), key('xex', MIB, 5),
      key('mod', 0, MIB), key('bots%2Fgsc', 0, 9),
    ].sort());
    expect(ranges.filter((range) => range.file.startsWith('mods/')).map((range) => range.file)).toEqual([
      'mods/bot_warfare/common_mp.ff', 'mods/bot_warfare/maps/mp/bots/_bot.gsc',
    ]);
    expect(blocks.entries.get(key('xex', MIB, 5)).headers.get('X-Total-Size')).toBe(String(MIB + 5));
    expect(ranges).toHaveLength(7);
    expect(ranges.every((range) => range.token === TOKEN)).toBe(true);
    expect(page.filePrefetch).toMatchObject({ active: false, cachedMb: 1 });
    expect(page.filePrefetch.fetchedMb).toBeCloseTo(4, 4);
  });

  /** Runs the page that the lobby embeds, against a fake Fridge. */
  async function preload({ hash = `#fridge_token=${TOKEN}`, search = '?map=mp_rust', referrer = 'https://cozycommons.dev/', framed = true, caches, fetch }) {
    const posts = [];
    const handlers = {};
    const window = {
      location: { origin: ORIGIN, pathname: '/arcade/mw2/web/preload', search, hash },
      addEventListener: (type, run) => { handlers[type] = run; },
    };
    window.parent = framed ? { postMessage: (data, target) => posts.push({ data, target }) } : window;
    const history = { replaceState: vi.fn() };
    const script = /<script>([\s\S]*)<\/script>/.exec(preloadPage)[1];
    new Function('window', 'document', 'history', 'caches', 'fetch', script)(window, { referrer }, history, caches, fetch);
    return { posts, handlers, history };
  }
  const program = (requests = []) => async (url, { headers }) => {
    requests.push({ url, headers });
    if (headers['If-None-Match']) return new Response(null, { status: 304 });
    return new Response('program', { headers: { ETag: '"v1"' } });
  };
  const stores = () => {
    const byName = { 'cozy-mw2-program-v1': memoryCache(), 'cozy-bo1-fridge-v1': memoryCache() };
    return { byName, open: async (name) => byName[name] };
  };

  it('preloads from the lobby exactly the blocks that the game page looks for, and reports only sizes', async () => {
    const ranges = [];
    const requests = [];
    const serveFiles = rangeServer(ranges);
    const serveProgram = program(requests);
    const fetch = (url, init) => (url.includes('/bin/web/') ? serveProgram : serveFiles)(url, init);
    const caches = stores();
    const { posts, history } = await preload({ caches, fetch });
    await vi.waitFor(() => expect(posts.at(-1).data.done).toBe(true));

    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/arcade/mw2/web/preload?map=mp_rust');
    expect(posts.every((post) => post.target === 'https://cozycommons.dev')).toBe(true);
    expect(posts.at(-1).data).toEqual({ type: 'cozy-mw2-preload', map: 'mp_rust', wasmReady: true, cachedMb: 5, totalMb: 5, done: true });
    expect(JSON.stringify(posts)).not.toMatch(/mw2f|https:\/\/api|sha|error/i);
    expect([...caches.byName['cozy-mw2-program-v1'].entries.keys()].sort()).toEqual([
      `${ORIGIN}/arcade/mw2/fridge/bin/web/mw2mp.js`, `${ORIGIN}/arcade/mw2/fridge/bin/web/mw2mp.wasm`,
    ]);

    // The game page then finds every block, and a second preload asks only whether the engine changed.
    const stored = ranges.length;
    const page = fridgeShell({ fetch: serveFiles, caches });
    await page.startMw2FilePrefetch();
    expect(page.filePrefetch.fetchedMb).toBe(0);
    expect(page.filePrefetch.cachedMb).toBeCloseTo(page.filePrefetch.totalMb, 6);
    const again = await preload({ caches, fetch });
    await vi.waitFor(() => expect(again.posts.at(-1).data.done).toBe(true));
    expect(ranges).toHaveLength(stored);
    expect(requests.slice(2).map((request) => request.headers['If-None-Match'])).toEqual(['"v1"', '"v1"']);
  });

  it('preloads nothing without a token or a lobby, and never posts to an unknown page', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 404 }));
    for (const options of [{ hash: '' }, { framed: false }, { hash: '', search: `?map=mp_rust&fridge_token=${TOKEN}` }]) {
      const { posts } = await preload({ caches: stores(), fetch, ...options });
      expect(posts).toEqual([]);
    }
    expect(fetch).not.toHaveBeenCalled();

    for (const referrer of ['', 'https://cozycommons.dev.evil.test/', 'https://evilcozycommons.dev/', 'http://cozycommons.dev/']) {
      const { posts } = await preload({ caches: stores(), fetch, referrer });
      expect(posts).toEqual([]);
    }
    const { posts } = await preload({ caches: stores(), fetch, referrer: 'http://localhost:5173/', search: '?map=../../x' });
    await vi.waitFor(() => expect(posts.at(-1).data.done).toBe(true));
    expect(posts[0]).toEqual({
      target: 'http://localhost:5173',
      data: { type: 'cozy-mw2-preload', map: 'mp_rust', wasmReady: false, cachedMb: 0, totalMb: 0, done: false },
    });
    expect(posts.at(-1).data.wasmReady).toBe(false);
  });

  it('stops the preload when the lobby removes it', async () => {
    const signals = [];
    const fetch = (url, { signal }) => {
      signals.push(signal);
      return new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    };
    const { posts, handlers } = await preload({ caches: stores(), fetch });
    await vi.waitFor(() => expect(signals).toHaveLength(4));
    handlers.pagehide();
    await new Promise((settle) => { setTimeout(settle, 20); });
    expect(signals).toHaveLength(4);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(posts).toHaveLength(1);
  });

  it('stops prefetching in a match and never rejects when the cache is unusable', async () => {
    const blocks = memoryCache();
    const signals = [];
    let ingame = false;
    const ranges = [];
    const serve = rangeServer(ranges);
    const hang = (url, init) => {
      if (url.endsWith('manifest.json')) return serve(url, init);
      signals.push(init.signal);
      ingame = true;
      return new Promise((_, reject) => { init.signal.addEventListener('abort', () => reject(init.signal.reason)); });
    };
    await fridgeShell({ fetch: hang, caches: { open: async () => blocks }, ingame: () => ingame }).startMw2FilePrefetch();
    expect(signals).toHaveLength(4);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(blocks.entries.size).toBe(0);

    const full = { ...memoryCache(), put: async () => { throw new DOMException('full', 'QuotaExceededError'); } };
    await expect(fridgeShell({ fetch: serve, caches: { open: async () => full } }).startMw2FilePrefetch()).resolves.toBeUndefined();
    const blocked = { open: async () => { throw new DOMException('no', 'SecurityError'); } };
    await expect(fridgeShell({ fetch: serve, caches: blocked }).startMw2FilePrefetch()).resolves.toBeUndefined();
    await expect(fridgeShell({ fetch: serve, caches: undefined }).startMw2FilePrefetch()).resolves.toBeUndefined();
  });

  it('shows tagged log lines on the splash without the Fridge or relay ticket', () => {
    const shown = [];
    const showLiveLog = new Function('setText', `
      ${shellSlice('var liveLogPattern =', 'function appendLog(text)')}
      return showLiveLog;
    `)((id, text) => shown.push([id, text]));
    showLiveLog(`[io] GET ok X-Cozy-Fridge-Token=${TOKEN}`);
    showLiveLog('12:00 [cozy] relay ?ticket=mw2t.pay-load.sig_1 joined');
    showLiveLog('untagged line');
    expect(shown).toEqual([
      ['splash-live-log', '[io] GET ok X-Cozy-Fridge-Token=(ticket)'],
      ['splash-live-log', '[cozy] relay ?ticket=(ticket) joined'],
    ]);
  });
});

/** The shell's match recorder against a fake engine. `tick()` is one second of play. */
function traceShell({ hash = '', query = '', engine = {} } = {}) {
  const ring = [];
  const state = { frames: 0, guestFrames: 0, draws: 0, ingame: '0', svRunning: '1' };
  const Module = {
    _rex_webgpu_presented_frames: () => state.frames,
    _rex_webgpu_perf_stat: (i) => [60, 41.26, 30, 64, 16.6, state.frames][i] ?? 0,
    _rex_webgpu_phase_stat: (i) => ({ 10: 5, 13: 2, 14: 1, 16: state.draws / (state.guestFrames || 1), 22: state.guestFrames })[i] ?? 0,
    _rex_webgpu_hitch_count: () => ring.length,
    _rex_webgpu_hitch_read: (i, field) => (i >= ring.length - 128 && i < ring.length ? ring[i][field] ?? 0 : NaN),
    arguments: [`--web_fridge_token=${TOKEN}`],
    ...engine,
  };
  const elements = {};
  const $ = (id) => (elements[id] ??= { textContent: '', dataset: {}, disabled: true, addEventListener: (_, run) => { elements[id].click = run; } });
  const clock = { now: 1000 };
  const window = { Module };
  const saved = [];
  const document = { body: { appendChild: () => {} }, createElement: () => ({ click() { saved.push(this.download); }, remove: () => {} }) };
  const api = new Function(
    'window', 'Module', '$', 'performance', 'document', 'URL', 'Blob', 'setTimeout', 'paramOf', 'readDvar', 'boot', 'engineLoad',
    'filePrefetch', 'adapterInfo', 'canvas', 'hasBotWarfare', 'crashed', `
    ${shellSlice('function resolvedMap()', 'function isSameOriginFridgeUrl(rawUrl)')}
    ${shellSlice('function parsedBotCount()', 'function parsedEngineLoadout()')}
    ${shellSlice('function parsedBotNames()', 'function feedCharStream(')}
    ${shellSlice('// In the order of HitchCause', 'var hasBotWarfare = false;')}
    return { sampleTrace, showTrace, showServerStats, readServerStats, resetTraceHitches, parsedBotCount, parsedBotDifficulty, parsedBotNames, BOT_SKILLS };
  `)(
    window, Module, $, { now: () => clock.now }, document, { createObjectURL: () => 'blob:trace', revokeObjectURL: () => {} }, Blob, () => {},
    (key) => new URLSearchParams(hash).get(key) || new URLSearchParams(query).get(key) || '',
    (name) => (name === 'sv_running' ? state.svRunning : state.ingame),
    { startedAt: 0, firstFrameMs: 900, playableMs: 1500, wasmFetchMs: 200, wasmCompileMs: 300, thaws: 1, errors: [`GET ?fridge_token=${TOKEN}`] },
    { cached: true },
    { cachedMb: 120.04, fetchedMb: 8 },
    { vendor: 'nvidia', architecture: 'lovelace' },
    { width: 1280, height: 720 },
    true,
    false,
  );
  const tick = ({ frames = 60, draws = 1000 } = {}) => {
    clock.now += 1000;
    state.frames += frames;
    state.guestFrames += frames;
    state.draws += frames * draws;
    api.sampleTrace();
    api.showTrace();
    api.showServerStats();
  };
  const hitch = (cause, ms) => ring.push({ 0: ring.length + 1, 1: ms, 2: cause === 1 ? ms - 5 : 0, 9: 800, 14: cause, 15: clock.now });
  return { ...api, tick, hitch, ring, state, saved, $, window, text: (id) => $(id).textContent };
}

describe('Modern Warfare 2 match trace', () => {
  it('explains frame drops by cause', () => {
    const page = traceShell();
    page.tick();
    page.tick();
    expect(page.text('hitch-summary')).toBe('No frame drops >=25ms');
    expect(page.text('fps-low')).toBe('1% low 41 fps');
    for (const ms of [64, 31, 40]) page.hitch(1, ms);
    page.hitch(5, 90);
    page.hitch(99, 26);
    page.tick();
    expect(page.text('hitch-count')).toBe('Hitches 5');
    expect(page.text('hitch-summary')).toBe(
      '5 hitches (>=25ms): 3x Pipeline compile (max 64ms), 1x Fridge network/thaw (max 90ms), 1x Unattributed (max 26ms)',
    );
    // Already counted hitches are not counted again, and an engine reset starts over.
    page.tick();
    expect(page.text('hitch-count')).toBe('Hitches 5');
    page.ring.length = 0;
    page.tick();
    expect(page.text('hitch-summary')).toBe('No frame drops >=25ms');
  });

  it('does not claim a smooth match when the engine cannot report frame drops', () => {
    const page = traceShell({ engine: { _rex_webgpu_hitch_read: undefined } });
    page.tick();
    page.tick();
    expect(page.text('hitch-summary')).toBe('This engine build does not report frame drops.');
    expect(page.window.__cozyGoldenTrace()).toMatchObject({ hitchTotal: null, hitches: [] });
  });

  it('records each second, keeps the newest 10 minutes and all hitches that the engine still had', () => {
    const page = traceShell({ query: 'map=mp_terminal&bots=17' });
    page.tick();
    page.state.ingame = '1';
    page.hitch(1, 64);
    page.tick({ frames: 50, draws: 1200 });
    const trace = page.window.__cozyGoldenTrace();
    expect(trace.samples).toEqual([
      { tSec: 3, fps: 50, low1Fps: 41.3, avgMs: 20, maxMs: 64, draws: 1200, passes: 8, hitches: 1, clIngame: true, svRunning: true },
    ]);
    expect(trace.match).toEqual({ map: 'mp_terminal', gametype: 'war', bots: 17, botDifficulty: 'mixed', botWarfare: true });
    expect(trace.boot).toEqual({ wasmFetchMs: 200, wasmCompileMs: 300, firstFrameMs: 900, playableMs: 1500, thaws: 1 });
    expect(trace.cache).toEqual({ wasmCached: true, prefetchCachedMb: 120, prefetchFetchedMb: 8 });
    expect(trace.hitches).toHaveLength(1);
    expect(trace.hitches[0]).toMatchObject({ tSec: 3, clIngame: true, cause: 'Pipeline compile', ms: 64, pipelineMs: 59, draws: 800, swapWaitMs: 0, ioRetries: 0, gpuLagFrames: 0 });

    for (let i = 0; i < 150; i += 1) page.hitch(7, 30);
    for (let i = 0; i < 700; i += 1) page.tick();
    const long = page.window.__cozyGoldenTrace();
    expect(long.samples).toHaveLength(600);
    expect(long.samples.at(-1).tSec).toBe(703);
    expect(long.hitchTotal).toBe(151);
    expect(long.hitches).toHaveLength(129);

    page.$('export-trace').click();
    expect(page.saved[0]).toMatch(/^mw2-trace-mp_terminal-\d{4}-\d\d-\d\dT[\d-]+Z\.json$/);
  });

  it('never puts the Fridge token or relay ticket in the trace, and hands out copies', () => {
    const ticket = 'mw2t.pay-load.sig_1';
    const page = traceShell({
      query: `ws=wss://play.example.test/arcade/mw2/relay/mw2-abc123?ticket=${ticket}&map=${TOKEN}&gametype=${ticket}&bot_difficulty=${TOKEN}`,
      hash: `fridge_token=${TOKEN}&name=Ghost`,
    });
    page.tick();
    page.hitch(6, 33);
    page.tick();
    const text = JSON.stringify(page.window.__cozyGoldenTrace());
    expect(text).not.toMatch(/mw2[a-z]\.|token|ticket|wss?:|https?:|Ghost/i);
    expect(JSON.parse(text).match).toMatchObject({ map: 'mp_rust', gametype: 'war', botDifficulty: 'mixed' });

    page.window.__cozyGoldenTrace().samples.length = 0;
    expect(page.window.__cozyGoldenTrace().samples).toHaveLength(1);
    expect(() => { page.window.__cozyGoldenTrace = null; }).toThrow(TypeError);
  });

  it('shows the server tick in a match and says whether the server is the slow part', () => {
    const stats = [13.2, 14, 22.6, 50.1, 50, 72, 1.4, 1.5, 6.7, 128, 12];
    const page = traceShell({ engine: { _rex_mw2_server_stat: (i) => stats[i] } });
    const health = () => [page.text('server-health'), page.$('server-health').dataset.state];
    page.tick();
    expect(page.$('server-tick').hidden).toBe(true);

    page.state.ingame = '1';
    page.tick();
    expect(page.$('server-tick').hidden).toBe(false);
    expect(page.text('server-rate')).toBe('20.0 Hz (50.0 ms p50 · 72 ms max)');
    expect(page.text('server-frame')).toBe('14.0 ms p50 · 22.6 ms max');
    expect(page.text('server-bots')).toBe('1.5 ms p50 · 6.7 ms max');
    expect(health()).toEqual(['Smooth', 'ok']);

    for (const [frame, interval, text, state] of [
      [34.9, 56, 'Smooth', 'ok'], [35, 50, 'Busy', 'warn'], [14, 56.1, 'Busy', 'warn'], [44.9, 65, 'Busy', 'warn'],
      [45, 50, 'Server Lag', 'error'], [14, 65.1, 'Server Lag', 'error'], [14, 50, 'Smooth', 'ok'],
    ]) {
      stats[1] = frame;
      stats[4] = interval;
      page.tick();
      expect(health()).toEqual([text, state]);
    }

    // A server that stops ticking keeps its last good times.
    stats[10] = 3200;
    page.tick();
    expect(health()).toEqual(['Server Lag', 'error']);
    expect(page.text('server-rate')).toBe('No tick for 3.2 s');
    // The same old times in a match on another player's server are not about that match.
    page.state.svRunning = '0';
    page.tick();
    expect(page.$('server-tick').hidden).toBe(true);
  });

  it('puts only the server numbers in the trace, with unavailable ones as null', () => {
    const stats = [13.2, 14.126, 22.6, 50.1, 50, 72, -1, NaN, Infinity, 90, 12];
    const page = traceShell({ hash: `fridge_token=${TOKEN}`, engine: { _rex_mw2_server_stat: (i) => stats[i] } });
    page.state.ingame = '1';
    page.tick();
    page.tick();
    const expected = {
      svFrameLastMs: 13.2, svFrameP50Ms: 14.13, svFrameMaxMs: 22.6,
      tickIntervalLastMs: 50.1, tickIntervalP50Ms: 50, tickIntervalMaxMs: 72,
      botFrameLastMs: null, botFrameP50Ms: null, botFrameMaxMs: null,
      samples: 90, tickAgeMs: 12,
    };
    const trace = page.window.__cozyGoldenTrace();
    expect(trace.schema).toBe('cozy-mw2-golden-trace/v1');
    expect(trace.serverStats).toEqual(expected);
    expect(trace.samples).toHaveLength(1);
    expect(trace.samples[0].serverStats).toEqual(expected);
    expect(JSON.stringify(trace)).not.toMatch(/mw2[a-z]\.|token|ticket|wss?:|https?:/i);
    expect(page.text('server-bots')).toBe('– p50 · – max');
  });

  it('hides the server tick when the engine does not report one', () => {
    const noTicks = (i) => (i === 9 ? 0 : -1);
    const stopped = () => { throw new Error('unreachable'); };
    for (const stat of [undefined, noTicks, stopped]) {
      const page = traceShell({ engine: { _rex_mw2_server_stat: stat } });
      page.state.ingame = '1';
      page.tick();
      page.tick();
      expect(page.readServerStats()).toBeNull();
      expect(page.$('server-tick').hidden).toBe(true);
      const trace = page.window.__cozyGoldenTrace();
      expect(trace.serverStats).toBeNull();
      expect(trace.samples[0]).not.toHaveProperty('serverStats');
    }
  });

  it('never re-runs applyLobbyDvars or setPlayerData after START GAME is pressed', () => {
    const retryLoop = shellSlice("splashPhase = 'loading-map';", 'async function driveGuestToJoinBrowser()')
      .replace(/\/\/[^\n]*/g, '');
    expect(retryLoop).not.toContain('applyLobbyDvars');
    expect(retryLoop).not.toContain('applyAllCustomClasses');
    expect(retryLoop).not.toContain('setPlayerData');
  });

  it('accepts all 17 persona names and maps every difficulty to a bots_skill', () => {
    const names = MW2_BOT_PERSONA_NAMES.join(',');
    const page = traceShell({ hash: new URLSearchParams({ bot_names: `${names},Extra` }).toString(), query: 'bots=40&bot_difficulty=veteran' });
    expect(page.parsedBotNames()).toBe(names);
    expect(page.parsedBotCount()).toBe(17);
    expect(page.parsedBotDifficulty()).toBe('veteran');
    expect(page.BOT_SKILLS).toEqual({ mixed: 0, recruit: 1, regular: 3, hardened: 5, veteran: 7 });
    for (const query of ['', 'bot_difficulty=constructor']) expect(traceShell({ query }).parsedBotDifficulty()).toBe('mixed');
  });
});

describe('Modern Warfare 2 menu pacing', () => {
  /** The shell's host launch against a fake engine with a virtual clock. */
  async function hostLaunch(filePrefetch) {
    const clock = { now: 0 };
    const taps = [];
    const events = [];
    const dvars = { ui_mapname: 'mp_rust', cl_ingame: '0', sv_running: '0' };
    const Module = { _rex_webgpu_presented_frames: () => Math.floor(clock.now * 0.06) };
    const shellCode = shellSlice('function filesReadyLocally()', 'async function driveHostIntoMatch()');
    const host = shellSlice('async function driveHostIntoMatch()', "for (var attempt = 1;").replace(/$/, '\n}');
    const { filesReadyLocally, pacing } = new Function('filePrefetch', `
      ${shellCode.slice(0, shellCode.indexOf('function startMatchAutomation()'))}
      return { filesReadyLocally, pacing: { WAN_PACING, LOCAL_PACING, WAN_READY, LOCAL_READY } };
    `)(filePrefetch);
    const drive = new Function('filesReadyLocally', 'pacing', 'tapMenuKey', 'applyLobbyDvars', 'readDvar', 'setTimeout', 'Module', 'performance', `
      var { WAN_PACING, LOCAL_PACING } = pacing;
      var mapIssuedAt, splashPhase, splashThawText, setupProgress, enteringAt, crashed = false, hasBotWarfare = true;
      var map = 'mp_rust', gametype = 'war', bots = 11, difficulty = 'mixed', localPlayers = 1;
      var appendLog = function() {};
      ${host}
      return driveHostIntoMatch;
    `)(
      filesReadyLocally, pacing,
      async (code, hold, wait) => { taps.push([code, hold, wait]); events.push(code); },
      (first) => events.push(`dvars:${first}`),
      (name) => dvars[name],
      (run, ms) => { events.push(ms); run(); },
      Module, { now: () => clock.now },
    );
    await drive();
    return { local: filesReadyLocally(), taps, events, pacing };
  }

  it('uses the fast menu steps only when every file is on this device', async () => {
    const local = await hostLaunch({ active: false, totalMb: 120, cachedMb: 100, fetchedMb: 19.6 });
    expect(local.local).toBe(true);
    expect(local.events).toEqual([
      'dvars:true', 200, 'ArrowDown', 'ArrowDown', 'Space', 'ArrowDown', 'Space', 500, 'dvars:false', 220, 'Space',
    ]);
    expect(local.taps).toEqual([
      ['ArrowDown', 110, 220], ['ArrowDown', 110, 220], ['Space', 120, 850],
      ['ArrowDown', 110, 220], ['Space', 120, 950], ['Space', 120, 800],
    ]);
    expect(local.pacing.LOCAL_READY).toEqual({ frames: 60, settled: 2, uiMs: 750 });

    for (const state of [
      { active: false, totalMb: 0, cachedMb: 0, fetchedMb: 0 },
      { active: true, totalMb: 120, cachedMb: 120, fetchedMb: 0 },
      { active: false, totalMb: 120, cachedMb: 100, fetchedMb: 19.4 },
    ]) {
      const wan = await hostLaunch(state);
      expect(wan.local).toBe(false);
      expect(wan.events).toEqual([
        'dvars:true', 400, 'ArrowDown', 'ArrowDown', 'Space', 'ArrowDown', 'Space', 750, 'dvars:false', 300, 'Space',
      ]);
      expect(wan.taps).toEqual([
        ['ArrowDown', 120, 350], ['ArrowDown', 120, 350], ['Space', 120, 1300],
        ['ArrowDown', 120, 350], ['Space', 120, 1400], ['Space', 120, 1200],
      ]);
      expect(wan.pacing.WAN_READY).toEqual({ frames: 120, settled: 3, uiMs: 2200 });
    }
  });

  it('hides the menu keys hint during an active match even without pointer lock', () => {
    const hint = { hidden: false };
    const splash = { hidden: true };
    const hud = { classList: { contains: () => true } };
    let ingame = '0';
    const updateMenuKeysHint = new Function('$', 'hud', 'document', 'started', 'crashed', 'readDvar', `
      ${shellSlice('function updateMenuKeysHint()', 'document.addEventListener(\'pointerlockchange\'')}
      return updateMenuKeysHint;
    `)(
      (id) => (id === 'menu-keys-hint' ? hint : splash),
      hud,
      { pointerLockElement: null },
      true,
      false,
      () => ingame,
    );
    updateMenuKeysHint();
    expect(hint.hidden).toBe(false);
    ingame = '1';
    updateMenuKeysHint();
    expect(hint.hidden).toBe(true);
  });
});

describe('Modern Warfare 2 menu keys', () => {
  function keys() {
    const state = { ingame: '0', locked: null, focus: 'CANVAS', started: true, crashed: false };
    const sent = [];
    const handlers = {};
    const window = {
      addEventListener: (type, run) => { handlers[type] = run; },
      dispatchEvent: (event) => sent.push([event.type, event.code]),
    };
    const document = {
      get pointerLockElement() { return state.locked; },
      get activeElement() { return { tagName: state.focus }; },
      addEventListener: () => {},
    };
    new Function('window', 'document', 'readDvar', 'state', '$', 'heldPhysicalKeys', 'heldMouseButtons',
      `with (state) { ${shellSlice('var ENGINE_KEYS = {', 'var fullscreenButtons =')} }`)(
      window, document, () => state.ingame, state, () => ({ addEventListener: () => {} }), new Set(), new Set(),
    );
    /** What the engine gets for one real key event: the translated key, or the same key if the page leaves it alone. */
    const press = (type, code, { repeat = false, isTrusted = true } = {}) => {
      const event = { type, code, repeat, isTrusted, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
      sent.length = 0;
      handlers[type](event);
      if (!event.preventDefault.mock.calls.length) return sent.length ? sent.map((s) => s[1]).join() : code;
      expect(event.stopImmediatePropagation).toHaveBeenCalled();
      expect(sent.at(-1)?.[0]).toBe(type);
      return sent.at(-1)[1];
    };
    const tap = (code) => {
      const down = press('keydown', code);
      expect(press('keyup', code)).toBe(down);
      return down;
    };
    return { state, sent, handlers, press, tap };
  }
  const KEYS = ['Enter', 'Backspace', 'Escape', 'KeyE', 'BracketLeft', 'PageUp', 'BracketRight', 'PageDown', 'KeyW'];

  it('maps PC keys to the pad buttons in the menus and leaves the match controls alone', () => {
    const page = keys();
    expect(KEYS.map(page.tap)).toEqual(['Space', 'KeyC', 'KeyC', 'KeyG', 'KeyQ', 'KeyQ', 'KeyG', 'KeyG', 'KeyW']);
    page.state.ingame = '1';
    expect(KEYS.map(page.tap)).toEqual(['Space', 'KeyC', 'Escape', 'KeyE', 'KeyQ', 'KeyQ', 'KeyG', 'KeyG', 'KeyW']);
    page.state.locked = {};
    expect(KEYS.map(page.tap)).toEqual(['Space', 'Backspace', 'Escape', 'KeyE', 'BracketLeft', 'PageUp', 'BracketRight', 'PageDown', 'KeyW']);
    page.state.ingame = '0';
    expect(KEYS.map(page.tap)).toEqual(['Space', 'KeyC', 'KeyC', 'KeyE', 'BracketLeft', 'PageUp', 'BracketRight', 'PageDown', 'KeyW']);
  });

  it('ignores scripted keys, page controls, and keys before the start or after a crash', () => {
    const page = keys();
    expect(page.press('keydown', 'Enter', { isTrusted: false })).toBe('Enter');
    for (const focus of ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']) {
      page.state.focus = focus;
      expect(page.tap('Enter')).toBe('Enter');
    }
    page.state.focus = 'CANVAS';
    page.state.started = false;
    expect(page.tap('Enter')).toBe('Enter');
    Object.assign(page.state, { started: true, crashed: true });
    expect(page.tap('Enter')).toBe('Enter');
  });

  it('releases the key that it pressed, whatever changed while it was held', () => {
    const page = keys();
    expect(page.press('keydown', 'KeyE')).toBe('KeyG');
    Object.assign(page.state, { ingame: '1', locked: {}, focus: 'INPUT' });
    expect(page.press('keyup', 'KeyE')).toBe('KeyG');

    // Held as melee, so it stays melee when the match ends.
    page.state.focus = 'CANVAS';
    expect(page.press('keydown', 'KeyE')).toBe('KeyE');
    Object.assign(page.state, { ingame: '0', locked: null });
    expect(page.press('keydown', 'KeyE', { repeat: true })).toBe('KeyE');
    expect(page.press('keyup', 'KeyE')).toBe('KeyE');

    page.press('keydown', 'Enter');
    page.press('keydown', 'Escape');
    page.sent.length = 0;
    page.handlers.blur();
    expect(page.sent).toEqual([['keyup', 'Space'], ['keyup', 'KeyC']]);
    page.sent.length = 0;
    page.handlers.blur();
    expect(page.sent).toEqual([]);
  });
});

describe('Modern Warfare 2 pause menu, fullscreen and held inputs', () => {
  const pages = [];
  afterEach(() => { for (const page of pages.splice(0)) page.window.close(); });

  /**
   * The whole shell page, started, with a fake engine that listens as emscripten_input_driver.cpp does. Real input cannot
   * be made in jsdom, so events marked `trusted` stand in for it.
   */
  async function play({ ingame = '1', lock = async () => {}, locked = true, query = 'map=mp_underpass&gametype=dom&bots=17&room=mw2-abc123' } = {}) {
    const html = shell.replaceAll('event.isTrusted', '(event.isTrusted || event.trusted)');
    const state = { ingame, locked: null, fullscreen: null, width: 1280 };
    const dom = new JSDOM(html, {
      url: `${ORIGIN}/arcade/mw2/web/?${query}#fridge_token=${TOKEN}&autostart=1`,
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      virtualConsole: new VirtualConsole(),
      beforeParse(window) {
        Object.assign(window, {
          crossOriginIsolated: true,
          WebAssembly: { Memory: class {}, compile: async () => ({}), instantiate: async () => ({}) },
          fetch: async (url) => (String(url).endsWith('.json') ? Response.json({ files: [] }) : new Response('')),
          Response,
        });
        window.URL.createObjectURL = () => 'blob:mw2mp';
        window.URL.revokeObjectURL = () => {};
        Object.defineProperty(window.navigator, 'gpu', { value: { requestAdapter: async () => ({ info: { vendor: 'test' } }) } });
        Object.defineProperty(window, 'innerWidth', { get: () => state.width });
        Object.defineProperty(window.document, 'pointerLockElement', { get: () => state.locked });
        Object.defineProperty(window.document, 'fullscreenElement', { get: () => state.fullscreen });
      },
    });
    pages.push(dom);
    const { window } = dom;
    const { document } = window;
    const $ = (id) => document.getElementById(id);
    const canvas = $('canvas');
    const fire = (target, event, props = {}) => { target.dispatchEvent(Object.assign(event, { trusted: true }, props)); return event; };
    const setLock = (element) => {
      if (state.locked === element) return;
      state.locked = element;
      document.dispatchEvent(new window.Event('pointerlockchange'));
    };
    canvas.requestPointerLock = vi.fn(async (options) => { await lock(options); setLock(canvas); });
    document.exitPointerLock = vi.fn(() => setLock(null));
    const setFullscreen = (element) => { state.fullscreen = element; document.dispatchEvent(new window.Event('fullscreenchange')); };
    document.documentElement.requestFullscreen = vi.fn(async () => setFullscreen(document.documentElement));
    $('stage').requestFullscreen = vi.fn();
    document.exitFullscreen = vi.fn(async () => setFullscreen(null));

    await vi.waitFor(() => expect(window.Module).toBeTruthy());
    const engine = { keys: new Set(), buttons: new Set(), downs: [], clears: 0 };
    for (const [type, held, id] of [['key', engine.keys, 'code'], ['mouse', engine.buttons, 'button']]) {
      window.addEventListener(`${type}down`, (event) => { held.add(event[id]); engine.downs.push(event[id]); }, true);
      window.addEventListener(`${type}up`, (event) => held.delete(event[id]), true);
    }
    window.addEventListener('blur', () => { engine.clears += 1; engine.keys.clear(); engine.buttons.clear(); });
    let asked = '';
    let answer = '';
    Object.assign(window.Module, {
      _rex_bo1_cmd_char: (code) => { asked += String.fromCharCode(code); },
      _rex_bo1_dvar_query: () => {
        answer = { cl_ingame: state.ingame, sv_running: state.ingame, ui_mapname: 'mp_underpass' }[asked] ?? '?';
        asked = '';
        return answer.length;
      },
      _rex_bo1_dvar_char: (i) => answer.charCodeAt(i),
      _rex_webgpu_presented_frames: () => 1,
      _rex_input_set_mouse_sensitivity: vi.fn(),
      _rex_input_set_ads_sensitivity_scale: vi.fn(),
      rexPointerLock: { fsChange: vi.fn(), lockRejected: false },
    });
    if (ingame === '1') await vi.waitFor(() => expect($('boot-splash').hidden).toBe(true));
    else $('splash-dismiss').click();
    if (locked) setLock(canvas);
    engine.downs.length = 0;
    engine.clears = 0;

    const key = (type, code, props = {}) => fire(document.activeElement || document.body, new window.KeyboardEvent(type, { code, key: code, bubbles: true, cancelable: true, ...props }));
    const mouse = (type, target, button = 0) => fire(target, new window.MouseEvent(type, { button, detail: 1, bubbles: true, cancelable: true }));
    const click = (target) => { mouse('mousedown', target); target.focus?.(); mouse('mouseup', target); mouse('click', target); };
    const slide = (id, value) => { $(id).value = value; $(id).dispatchEvent(new window.Event('input', { bubbles: true })); };
    const resizeTo = (width) => { state.width = width; window.dispatchEvent(new window.Event('resize')); };
    const settle = (ms) => new Promise((done) => { setTimeout(done, ms); });
    /** Esc in a match: the browser frees the mouse and keeps the key. Waits until the menu takes a second Esc. */
    const pause = async () => { setLock(null); await settle(220); };
    return {
      window, document, $, canvas, state, engine, key, mouse, click, slide, resizeTo, settle, pause, setLock, setFullscreen,
      paused: () => !$('paused').hidden,
      drawer: () => !$('hud').classList.contains('collapsed'),
    };
  }

  it('adds the server tick to the drawer and to __cozyPerf on the real page', async () => {
    const page = await play();
    expect(page.window.__cozyPerf.snapshot()).toMatchObject({ game: 'mw2mp', ready: true, serverStats: null });
    expect(page.$('server-tick').hidden).toBe(true);
    page.window.Module._rex_mw2_server_stat = (i) => [13, 14, 22.6, 50, 50, 72, 1, 1.5, 6.7, 128, 12][i];
    await vi.waitFor(() => expect(page.$('server-tick').hidden).toBe(false), { timeout: 3000 });
    expect(page.$('server-health').textContent).toBe('Smooth');
    expect(page.window.__cozyPerf.snapshot().serverStats).toMatchObject({ svFrameP50Ms: 14, tickIntervalP50Ms: 50, botFrameP50Ms: 1.5, samples: 128 });
    expect(page.window.__cozyPerf.serverStats).toEqual(page.window.__cozyPerf.snapshot().serverStats);
  });

  it('pauses when the mouse is freed in a match, with the match named, and closes when it is locked again', async () => {
    const page = await play();
    expect(page.paused()).toBe(false);
    page.setLock(null);
    expect(page.paused()).toBe(true);
    expect(page.$('paused-match').textContent).toBe('DOMINATION // UNDERPASS · 17 BOTS');
    expect(page.$('stage').contains(page.$('paused'))).toBe(true);
    expect(page.document.activeElement.id).toBe('paused-resume');
    page.setLock(page.canvas);
    expect(page.paused()).toBe(false);
    expect(page.document.activeElement).toBe(page.canvas);
  });

  it('never pauses in the menus, behind the splash or drawer, after a stop, or before the mouse was ever locked', async () => {
    const menus = await play({ ingame: '0' });
    menus.setLock(null);
    expect(menus.paused()).toBe(false);

    const unlocked = await play({ locked: false });
    unlocked.document.dispatchEvent(new unlocked.window.Event('pointerlockchange'));
    expect(unlocked.paused()).toBe(false);

    const page = await play();
    page.$('boot-splash').hidden = false;
    page.setLock(null);
    expect(page.paused()).toBe(false);
    page.$('boot-splash').hidden = true;
    page.setLock(page.canvas);
    page.key('keydown', 'F9');
    expect(page.state.locked).toBe(null);
    expect([page.drawer(), page.paused()]).toEqual([true, false]);
    page.key('keydown', 'Escape');
    page.setLock(page.canvas);
    page.setLock(null);
    expect(page.paused()).toBe(true);
    page.window.Module.onAbort('test');
    expect([page.paused(), page.$('stopped').hidden]).toEqual([false, false]);
    page.key('keydown', 'Space');
    expect(page.engine.downs).toEqual([]);
  });

  it('closes the pause menu when the match ends', async () => {
    const page = await play();
    page.setLock(null);
    page.state.ingame = '0';
    await vi.waitFor(() => expect(page.paused()).toBe(false), { timeout: 2500 });
  });

  it('closes the drawer on Esc and resumes the match on Esc, and the game sees neither', async () => {
    const page = await play();
    page.key('keydown', 'F9');
    expect(page.drawer()).toBe(true);
    const close = page.key('keydown', 'Escape');
    page.key('keydown', 'Escape', { repeat: true });
    page.key('keyup', 'Escape');
    expect([close.defaultPrevented, page.drawer(), page.paused()]).toEqual([true, false, false]);
    expect(page.$('aim-hint').hidden).toBe(false);

    page.setLock(page.canvas);
    page.setLock(null);
    // The Esc that freed the mouse can still arrive as a key.
    page.key('keydown', 'Escape');
    page.key('keyup', 'Escape');
    expect(page.paused()).toBe(true);
    await page.settle(220);
    page.key('keydown', 'Escape', { repeat: true });
    expect(page.paused()).toBe(true);
    const resume = page.key('keydown', 'Escape');
    page.key('keydown', 'Escape', { repeat: true });
    page.key('keyup', 'Escape');
    expect([resume.defaultPrevented, page.paused()]).toEqual([true, false]);
    expect(page.engine.downs).toEqual([]);
    expect(page.canvas.requestPointerLock).toHaveBeenCalledWith({ unadjustedMovement: true });

    // Esc while unlocked in a match opens the pause menu instead of falling through to the engine.
    const unlocked = await play({ locked: false });
    const open = unlocked.key('keydown', 'Escape');
    unlocked.key('keyup', 'Escape');
    expect([open.defaultPrevented, unlocked.paused()]).toEqual([true, true]);
    expect(unlocked.engine.downs).toEqual([]);
  });

  it('keeps panel keys and clicks from the game, but not scripted launch keys or keys held since the match', async () => {
    const page = await play();
    page.key('keydown', 'KeyW');
    await page.pause();
    expect([...page.engine.keys]).toEqual([]);
    page.engine.downs.length = 0;
    const arrow = page.key('keydown', 'ArrowDown');
    for (const code of ['Space', 'KeyW', 'Tab']) { page.key('keydown', code); page.key('keyup', code); }
    page.mouse('mousedown', page.$('paused-mute'));
    page.mouse('mouseup', page.$('paused-mute'));
    expect(arrow.defaultPrevented).toBe(false);
    expect(page.engine.downs).toEqual([]);

    // Enter on Resume closes the menu on the way down, so its repeats are still the menu's.
    page.key('keydown', 'Enter');
    page.$('paused-resume').click();
    page.key('keydown', 'Enter', { repeat: true });
    page.key('keyup', 'Enter');
    expect(page.engine.downs).toEqual([]);
    page.key('keydown', 'KeyW');
    expect(page.engine.downs).toEqual(['KeyW']);

    page.key('keydown', 'F9');
    page.window.dispatchEvent(new page.window.KeyboardEvent('keydown', { code: 'Space' }));
    page.key('keydown', 'KeyR');
    expect(page.engine.downs).toEqual(['KeyW', 'Space']);
    page.mouse('mousedown', page.canvas);
    expect(page.drawer()).toBe(false);
  });

  it('opens the class menu with one KeyP press from the button or from P', async () => {
    for (const open of [(page) => page.click(page.$('paused-game-menu')), (page) => { page.key('keydown', 'KeyP'); page.key('keyup', 'KeyP'); }]) {
      const page = await play();
      await page.pause();
      open(page);
      expect([page.paused(), page.document.activeElement]).toEqual([false, page.canvas]);
      expect(page.engine.downs).toEqual(['KeyP']);
      expect([...page.engine.keys]).toEqual(['KeyP']);
      await page.settle(100);
      expect([...page.engine.keys]).toEqual([]);
    }
  });

  it('resumes from the button and the backdrop, falls back to a plain lock, and says what to do when refused', async () => {
    const plain = await play({ lock: async (options) => { if (options) throw new DOMException('no', 'NotSupportedError'); } });
    plain.setLock(null);
    plain.click(plain.$('paused-resume'));
    await vi.waitFor(() => expect(plain.state.locked).toBe(plain.canvas));
    expect(plain.canvas.requestPointerLock.mock.calls).toEqual([[{ unadjustedMovement: true }], []]);

    const page = await play({ lock: async () => { throw new DOMException('just left', 'SecurityError'); } });
    page.setLock(null);
    page.click(page.document.querySelector('.paused-card'));
    expect(page.paused()).toBe(true);
    // Dragging text out of the card onto the backdrop sends click to #paused, which must not resume.
    page.mouse('mousedown', page.$('paused-hint'));
    page.mouse('mouseup', page.$('paused'));
    page.mouse('click', page.$('paused'));
    expect(page.paused()).toBe(true);
    page.click(page.$('paused'));
    await page.settle(0);
    expect(page.canvas.requestPointerLock).toHaveBeenCalledTimes(1);
    expect([page.paused(), page.$('aim-hint').hidden, page.document.activeElement]).toEqual([false, false, page.canvas]);
    expect(page.engine.downs).toEqual([]);
    // The browser's pointerlockerror sets lockRejected on the engine; the next canvas click resets it so that click suppresses firing.
    page.window.Module.rexPointerLock.lockRejected = true;
    page.mouse('mousedown', page.canvas);
    expect(page.window.Module.rexPointerLock.lockRejected).toBe(false);
  });

  it('opens the drawer from the pause menu and leads back to the lobby', async () => {
    const page = await play();
    page.setLock(null);
    expect(page.$('paused-lobby').hidden).toBe(false);
    page.click(page.$('paused-perf'));
    expect([page.paused(), page.drawer()]).toEqual([false, true]);
  });

  it('keeps both mute buttons and both pairs of sliders in step', async () => {
    const page = await play();
    page.setLock(null);
    const mute = () => ['mute', 'paused-mute'].map((id) => [page.$(id).textContent, page.$(id).getAttribute('aria-pressed')]);
    page.click(page.$('paused-mute'));
    expect(mute()).toEqual([['Unmute', 'true'], ['Unmute', 'true']]);
    expect(page.window.Module.rexAudioMuted).toBe(true);
    page.click(page.$('mute'));
    expect(mute()).toEqual([['Mute', 'false'], ['Mute', 'false']]);

    for (const [from, to, value, scale] of [['paused-aim', 'aim', '70', 0.7], ['aim', 'paused-aim', '120', 1.2]]) {
      page.slide(from, value);
      expect([page.$(to).value, page.$('aim-value').textContent, page.$('paused-aim-value').textContent]).toEqual([value, `${value}%`, `${value}%`]);
      expect(page.window.Module._rex_input_set_ads_sensitivity_scale).toHaveBeenLastCalledWith(scale);
      expect(JSON.parse(page.window.localStorage.getItem('cozy-mw2-shell')).aim).toBe(Number(value));
    }
  });

  it('sends both sensitivity sliders through the shared setting', () => {
    const inputs = {};
    const $ = (id) => (inputs[id] ??= { value: '100', addEventListener: (_, run) => { inputs[id].input = run; } });
    let cs = 1;
    const shared = { createCsSens: () => ({ get: () => cs, set: (value) => { cs = Number(value); } }) };
    const body = shellSlice('var CS_PER_ENGINE = 5;', '  setInterval(function() {')
      .replace(/import\('\/arcade\/cozy-cs-sens\.mjs'\)[\s\S]*$/, "mouse = shared.createCsSens(); applyMouseSensitivity();");
    new Function('$', 'saved', 'storageKey', 'paramOf', 'window', 'shared', body)($, {}, 'k', () => '', {}, shared);
    for (const [from, to, value] of [['paused-sensitivity', 'sensitivity', '2.5'], ['sensitivity', 'paused-sensitivity', '0.8']]) {
      inputs[from].value = value;
      inputs[from].input();
      expect([cs, inputs[to].value]).toEqual([Number(value), value]);
      expect([inputs['sens-value'].textContent, inputs['paused-sens-value'].textContent]).toEqual(Array(2).fill(Number(value).toFixed(2)));
    }
  });

  it('puts the whole document in fullscreen, keeps both buttons in step, and never leaves the focus on one', async () => {
    const page = await play();
    const labels = () => ['fullscreen', 'paused-fullscreen'].map((id) => page.$(id).textContent);
    page.key('keydown', 'F9');
    page.click(page.$('fullscreen'));
    expect(page.document.documentElement.requestFullscreen).toHaveBeenCalledTimes(1);
    expect(page.$('stage').requestFullscreen).not.toHaveBeenCalled();
    expect(labels()).toEqual(['Leave Fullscreen', 'Leave Fullscreen']);
    expect(page.document.activeElement).not.toBe(page.$('fullscreen'));
    page.key('keydown', 'Escape');
    page.setLock(page.canvas);
    page.setLock(null);
    page.click(page.$('paused-fullscreen'));
    expect(page.document.exitFullscreen).toHaveBeenCalledTimes(1);
    expect(labels()).toEqual(['Fullscreen', 'Fullscreen']);
    expect(page.document.activeElement).not.toBe(page.$('paused-fullscreen'));
    page.click(page.$('corner'));
    page.click(page.$('corner'));
    expect(page.document.activeElement).toBe(page.canvas);
  });

  it('releases everything held on each change that can swallow a key-up, once and without a loop', async () => {
    const page = await play();
    const changes = {
      'enter fullscreen': () => page.setFullscreen(page.document.documentElement),
      'leave fullscreen': () => page.setFullscreen(null),
      F11: () => expect(page.key('keydown', 'F11').defaultPrevented).toBe(false),
      resize: () => page.resizeTo(page.state.width + 100),
      drawer: () => page.key('keydown', 'F9'),
      pause: () => page.setLock(null),
      'context menu': () => { page.state.locked = null; page.mouse('contextmenu', page.$('stage'), 2); },
      'window blur': () => page.window.dispatchEvent(new page.window.FocusEvent('blur')),
    };
    for (const [name, change] of Object.entries(changes)) {
      page.setLock(page.canvas);
      page.key('keydown', 'KeyW');
      page.key('keydown', 'ShiftLeft');
      page.mouse('mousedown', page.canvas);
      expect([page.engine.keys.size, page.engine.buttons.size], name).toEqual([2, 1]);
      page.engine.clears = 0;
      const ups = [];
      const note = (event) => ups.push(event.code ?? event.button);
      page.window.addEventListener('keyup', note, true);
      page.window.addEventListener('mouseup', note, true);
      change();
      page.window.removeEventListener('keyup', note, true);
      page.window.removeEventListener('mouseup', note, true);
      expect([page.engine.keys.size, page.engine.buttons.size], name).toEqual([name === 'F11' ? 1 : 0, 0]);
      expect(ups.slice(0, 2), name).toEqual(['KeyW', 'ShiftLeft']);
      expect(ups, name).toContain(0);
      expect(page.engine.clears, name).toBeGreaterThan(0);
      expect(page.engine.clears, name).toBeLessThanOrEqual(2);
      if (name === 'F11') page.key('keyup', 'F11');
      if (page.drawer()) page.key('keydown', 'Escape');
      page.key('keyup', 'Escape');
    }
    page.engine.clears = 0;
    page.window.dispatchEvent(new page.window.Event('resize'));
    expect(page.engine.clears).toBe(0);
    // Right-clicking on #canvas while unlocked (e.g. macOS ADS without pointer lock) keeps held keys intact.
    page.state.locked = null;
    page.key('keydown', 'ShiftLeft');
    page.mouse('mousedown', page.canvas, 2);
    page.mouse('contextmenu', page.canvas, 2);
    expect(page.engine.clears).toBe(0);
    expect([...page.engine.keys]).toContain('ShiftLeft');
    expect([...page.engine.buttons]).toContain(2);
  });

  it('releases a translated menu key under the name that the engine got, and keeps Ctrl to crouch in fullscreen', async () => {
    const page = await play({ ingame: '0', locked: false });
    page.canvas.focus();
    page.key('keydown', 'Enter');
    expect([...page.engine.keys]).toEqual(['Space']);
    page.resizeTo(1900);
    expect([...page.engine.keys]).toEqual([]);
    const { fsChange } = page.window.Module.rexPointerLock;
    expect(fsChange).not.toHaveBeenCalled();
    page.setFullscreen(page.document.documentElement);
    fsChange.mockClear();
    page.resizeTo(1920);
    expect(fsChange).toHaveBeenCalledTimes(1);
  });
});
