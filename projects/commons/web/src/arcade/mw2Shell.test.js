import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { serializeMw2EngineAllClasses } from './mw2Loadout.js';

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
