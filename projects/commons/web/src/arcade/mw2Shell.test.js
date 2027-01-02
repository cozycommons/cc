import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { MW2_BOT_PERSONA_NAMES, serializeMw2EngineAllClasses } from './mw2Loadout.js';

const shell = readFileSync(resolve(process.cwd(), '../backend/arcade/mw2_web/cozy_mw2_shell.html'), 'utf8');
const shellSlice = (from, to) => {
  const start = shell.indexOf(from);
  const end = shell.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`missing shell slice: ${from} .. ${to}`);
  return shell.slice(start, end);
};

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
    ].sort());
    expect(blocks.entries.get(key('xex', MIB, 5)).headers.get('X-Total-Size')).toBe(String(MIB + 5));
    expect(ranges).toHaveLength(5);
    expect(ranges.every((range) => range.token === TOKEN)).toBe(true);
    expect(page.filePrefetch).toMatchObject({ active: false, cachedMb: 1 });
    expect(page.filePrefetch.fetchedMb).toBeCloseTo(3, 4);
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
  const state = { frames: 0, guestFrames: 0, draws: 0, ingame: '0' };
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
  const $ = (id) => (elements[id] ??= { textContent: '', disabled: true, addEventListener: (_, run) => { elements[id].click = run; } });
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
    return { sampleTrace, showTrace, resetTraceHitches, parsedBotCount, parsedBotDifficulty, parsedBotNames, BOT_SKILLS };
  `)(
    window, Module, $, { now: () => clock.now }, document, { createObjectURL: () => 'blob:trace', revokeObjectURL: () => {} }, Blob, () => {},
    (key) => new URLSearchParams(hash).get(key) || new URLSearchParams(query).get(key) || '',
    () => state.ingame,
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
      { tSec: 3, fps: 50, low1Fps: 41.3, avgMs: 20, maxMs: 64, draws: 1200, passes: 8, hitches: 1, clIngame: true },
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
