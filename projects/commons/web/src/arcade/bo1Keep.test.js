import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAYING_LOCK, keepFiles, start } from '../../../backend/arcade/bo1_web/keep.mjs';
import { KEEP_BYTES, PART_BYTES, knows, knowsMap, nameOf, partsFor, partsToDrop, prefetchSoloParts, soloBootParts } from '../../../backend/arcade/bo1_web/parts.mjs';

const MB = PART_BYTES;
const file = (path, size, sha256 = `sha-${path}`) => ({ path, size, sha256 });
const manifests = (small = 10) => ({
  game: [
    ...['default_mp.xex', 'code_post_gfx_mp.ff', 'ui_mp.ff', 'common_mp.ff', 'ui_viewer_mp.ff', 'mp_nuked.ff', 'mp_villa.ff'].map((p) => file(p, 2 * MB + small)),
    file('images_low.pak', 2 * MB), file('images.pak', 5 * MB), file('snd.english.pak', MB), file('snd.all.pak', MB),
    file('snd_dev.english.pak', 2048), file('snd_dev.all.pak', 2048),
  ],
  update: ['default_mp.xexp', 'patch_mp.ff', 'img_patch.pak', 'patch_ui_mp.ff'].map((p) => file(p, 500)),
});

function browser({ taken = false, quota = 11e9 } = {}) {
  const kept = new Map();
  const store = {
    keys: async () => [...kept.keys()].map((url) => ({ url })),
    put: async (url, reply) => { kept.set(url, reply); },
    delete: async (url) => kept.delete(url),
    match: async (url) => kept.get(url),
  };
  vi.stubGlobal('caches', { open: async () => store });
  vi.stubGlobal('navigator', {
    storage: { estimate: async () => ({ quota, usage: 0 }) },
    locks: { request: vi.fn(async (name, options, work) => work(taken ? null : { name })) },
  });
  return kept;
}

function server(lists = manifests(), spoil = (reply) => reply) {
  const asked = [];
  vi.stubGlobal('fetch', vi.fn(async (url, { headers }) => {
    const [, area, path] = /\/arcade\/bo1\/fridge\/(\w+)\/(.+)$/.exec(url);
    if (path === 'manifest.json') return new Response(JSON.stringify({ files: lists[area] }));
    asked.push(`${area}/${path} ${headers.Range}`);
    const { size, sha256 } = lists[area].find((f) => f.path === path);
    const [start, end] = /(\d+)-(\d+)/.exec(headers.Range).slice(1).map(Number);
    expect(end).toBeLessThan(size);
    expect(headers['X-Cozy-Fridge-Token']).toBe('bf.x');
    return spoil(new Response(new Uint8Array(end - start + 1), { status: 206, headers: { ETag: `W/"${sha256}"` } }));
  }));
  return asked;
}

const want = { token: 'bf.x', mode: 'mp', map: 'mp_nuked' };
const signal = () => new AbortController().signal;

describe('Black Ops files kept from the lobby', () => {
  beforeEach(() => { browser(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('names each part the way the game does, with a short last one', () => {
    const parts = partsFor(manifests(), 'mp', 'mp_nuked').filter((p) => p.path === 'mp_nuked.ff');
    expect(parts.map((p) => p.name)).toEqual([
      'https://bo1-range-cache.local/sha-mp_nuked.ff/0-1048576',
      'https://bo1-range-cache.local/sha-mp_nuked.ff/1048576-1048576',
      'https://bo1-range-cache.local/sha-mp_nuked.ff/2097152-10',
    ]);
  });

  it('knows Multiplayer maps and the Zombies maps it has a list for, and nothing when a file is missing', () => {
    expect([knows('mp', 'mp_nuked'), knows('zm', 'zombie_theater'), knows('zm', 'zombietron')]).toEqual([true, true, true]);
    expect([['mp', '../x'], ['mp', undefined], ['mp', 'zombie_theater'], ['zm', 'mp_nuked'], ['zm', 'zombie_moon'], ['zm', undefined], ['cp', 'mp_nuked']].filter(([mode, map]) => knows(mode, map))).toEqual([]);
    expect([knowsMap('mp_nuked'), knowsMap('mp_villa'), knowsMap('mp_later'), knowsMap('toString')]).toEqual([true, true, false, false]);
    expect(partsFor(manifests(), 'mp', 'mp_cairo')).toEqual([]);
    expect(partsFor({ ...manifests(), update: [] }, 'mp', 'mp_nuked')).toEqual([]);
  });

  it('has a list for every Multiplayer map a room can pick, and only common parts for a new one', () => {
    const rooms = readFileSync(resolve(process.cwd(), '../backend/arcade/bo1_rooms.py'), 'utf8');
    const maps = [...rooms.matchAll(/^ {4}"(mp_\w+)": Bo1Map\(/gm)].map((m) => m[1]);
    expect(maps.length).toBeGreaterThan(10);
    expect(maps.filter((map) => !knowsMap(map))).toEqual([]);
    const lists = manifests();
    lists.game = lists.game.map((f) => (f.path.endsWith('.pak') ? { ...f, size: 2000 * MB } : f)).concat(maps.map((m) => file(`${m}.ff`, MB)), file('mp_later.ff', MB));
    const big = (map) => partsFor(lists, 'mp', map).filter((p) => /^(images|snd\.)/.test(p.path)).map((p) => p.name);
    const common = big('mp_later');
    expect(common.length).toBeGreaterThan(20);
    for (const map of maps) {
      const parts = big(map);
      expect(new Set(parts).size).toBe(parts.length);
      expect(common.filter((name) => !parts.includes(name))).toEqual([]);
      expect(parts.length).toBeGreaterThan(common.length + 90);
    }
  });

  it('gets the Zombies program, the zone files of the map and its pictures last', () => {
    const lists = (map) => ({
      game: ['default.xex', 'code_post_gfx.ff', 'treyarch.bik', 'snd_dev.english.pak', 'snd_dev.all.pak', 'frontend.ff', 'common_zombie.ff', `${map}_load.bik`, `${map}.ff`,
        'images_low.pak', 'snd.english.pak', 'snd.all.pak', 'images.pak'].map((p) => file(p, 30 * MB)),
      update: ['default.xexp', 'patch.ff', 'patch_ui.ff', 'img_patch.pak', 'common_zombie_patch.ff', `${map}_patch.ff`].map((p) => file(p, 500)),
    });
    const paths = (map) => [...new Set(partsFor(lists(map), 'zm', map).map((p) => p.path))];
    expect(paths('zombie_theater')).toHaveLength(19);
    expect(paths('zombie_theater').at(-1)).toBe('images.pak');
    expect(paths('zombietron')).not.toContain('common_zombie.ff');
    expect(paths('zombietron')).toContain('zombietron_patch.ff');
    expect(paths('zombie_pentagon').some((p) => /_mp|^mp_/.test(p))).toBe(false);
    expect(partsFor({ ...lists('zombie_theater'), update: [] }, 'zm', 'zombie_theater')).toEqual([]);
  });

  it('downloads every part once and says ready only after they are all there', async () => {
    const kept = browser();
    const asked = server();
    const told = [];
    expect(await keepFiles(want, signal(), (p) => told.push(p))).toBeTruthy();
    const parts = partsFor(manifests(), 'mp', 'mp_nuked');
    expect([...kept.keys()].sort()).toEqual(parts.map((p) => p.name).sort());
    expect(asked).toHaveLength(parts.length);
    expect(told.at(-1)).toBe(100);
    expect(told.slice(0, -1).every((p) => p < 100)).toBe(true);
    expect(await keepFiles(want, signal(), (p) => told.push(p))).toBeTruthy();
    expect(asked).toHaveLength(parts.length);
    expect(kept.get(parts[0].name).headers.get('X-Total-Size')).toBe(String(parts[0].total));
  });

  it('is not ready when the browser lost a part while the rest came in', async () => {
    const kept = browser();
    const [first] = partsFor(manifests(), 'mp', 'mp_nuked');
    server(manifests(), (reply) => { kept.delete(first.name); return reply; });
    const told = [];
    await expect(keepFiles(want, signal(), (p) => told.push(p))).rejects.toThrow('dropped');
    expect(told).not.toContain(100);
  });

  it.each([
    ['another version', () => new Response(new Uint8Array(10), { status: 206, headers: { ETag: '"other"' } })],
    ['a short part', (reply) => new Response(new Uint8Array(3), { status: 206, headers: reply.headers })],
    ['a refused token', () => new Response('', { status: 401 })],
  ])('keeps nothing from %s', async (_, spoil) => {
    const kept = browser();
    server(manifests(), spoil);
    await expect(keepFiles(want, signal(), () => {})).rejects.toThrow();
    expect(kept.size).toBe(0);
  });

  it('downloads nothing when the browser has no room for it', async () => {
    browser({ quota: 1e6 });
    const asked = server();
    const told = [];
    await start(want, (...args) => told.push(args));
    expect(asked).toEqual([]);
    expect(told).toEqual([[null, true]]);
  });

  it('gives up once on a refused token, and leaves trying again to the lobby', async () => {
    server(manifests(), () => new Response('', { status: 401 }));
    const told = [];
    await start(want, (...args) => told.push(args));
    expect(told.at(-1)).toEqual([null, undefined]);
    expect(told.filter(([p]) => p === null)).toHaveLength(1);
    const calls = fetch.mock.calls.length;
    await new Promise((done) => { setTimeout(done, 20); });
    expect(fetch.mock.calls.length).toBe(calls);
  });

  it('looks again without the server, and says so when a part is gone', async () => {
    vi.useFakeTimers();
    const kept = browser();
    server();
    const told = [];
    const over = start(want, (p) => told.push(p));
    await vi.waitFor(() => expect(told.at(-1)).toBe(100));
    const calls = fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(65000);
    expect([told.at(-1), fetch.mock.calls.length]).toEqual([100, calls]);
    kept.delete([...kept.keys()][3]);
    await vi.advanceTimersByTimeAsync(30000);
    await over;
    expect(told.at(-1)).toBe(null);
    vi.useRealTimers();
  });

  it('drops older versions first, then the oldest, and only as much as it must', () => {
    const lists = { game: [file('images.pak', 3e9, 'now')], update: [] };
    const part = (sha, i) => nameOf(sha, i * MB, MB);
    const names = Array.from({ length: 1500 }, (_, i) => part('now', i));
    names.splice(700, 0, part('before', 1), part('before', 2));
    const needed = [{ name: part('now', 0), length: MB }];
    const over = Math.ceil((names.length * MB - KEEP_BYTES) / MB);
    const drop = partsToDrop(names, needed, lists);
    expect(drop).toHaveLength(over);
    expect(drop.slice(0, 3)).toEqual([part('before', 1), part('before', 2), part('now', 1)]);
    expect(partsToDrop(names.slice(0, 100), needed, lists)).toEqual([]);
  });

  it.each([[true, 1600], [false, 1430]])('drops nothing while a game is open (%s)', async (taken, atLeast) => {
    const kept = browser({ taken });
    for (let i = 0; i < 1600; i += 1) kept.set(nameOf('old', i * MB, MB), new Response(''));
    server();
    await keepFiles(want, signal(), () => {});
    const old = [...kept.keys()].filter((name) => name.includes('/old/')).length;
    expect(navigator.locks.request).toHaveBeenCalledWith(PLAYING_LOCK, { ifAvailable: true }, expect.any(Function));
    if (taken) expect(old).toBe(atLeast);
    else expect(old).toBeLessThan(atLeast);
  });

  it('orders solo Zombies boot and map files ahead of frontend and trims the film when skipping intros', () => {
    const lists = {
      game: [
        'default.xex', 'code_post_gfx.ff', 'treyarch.bik', 'frontend.ff', 'snd_dev.english.pak', 'snd_dev.all.pak',
        'common_zombie.ff', 'zombie_pentagon.ff', 'zombie_pentagon_load.bik', 'images_low.pak', 'snd.english.pak', 'snd.all.pak', 'images.pak',
      ].map((p) => file(p, p.endsWith('_load.bik') ? 10 * MB : 2 * MB)),
      update: ['default.xexp', 'patch.ff', 'img_patch.pak', 'common_zombie_patch.ff', 'zombie_pentagon_patch.ff'].map((p) => file(p, 500)),
    };
    const watching = soloBootParts(lists, 'zombie_pentagon', { skipIntro: false });
    const skipping = soloBootParts(lists, 'zombie_pentagon', { skipIntro: true });
    const paths = [...new Set(skipping.map((p) => p.path))];
    expect(paths).not.toContain('frontend.ff');
    expect(paths).not.toContain('treyarch.bik');
    expect(paths).not.toContain('images.pak');
    expect(paths.indexOf('zombie_pentagon.ff')).toBeLessThan(paths.indexOf('images_low.pak'));
    expect(watching.filter((p) => p.path === 'zombie_pentagon_load.bik')).toHaveLength(10);
    expect(skipping.filter((p) => p.path === 'zombie_pentagon_load.bik')).toHaveLength(2);
  });

  it('prefetches missing solo parts into the range cache once and skips when already warm or aborted', async () => {
    const lists = {
      game: ['default.xex', 'code_post_gfx.ff', 'snd_dev.english.pak', 'snd_dev.all.pak', 'common_zombie.ff', 'zombie_theater.ff', 'zombie_theater_load.bik', 'images_low.pak', 'snd.english.pak', 'snd.all.pak'].map((p) => file(p, MB)),
      update: ['default.xexp', 'patch.ff', 'img_patch.pak', 'common_zombie_patch.ff', 'zombie_theater_patch.ff'].map((p) => file(p, 500)),
    };
    const kept = browser();
    const asked = server(lists);
    const first = await prefetchSoloParts({ token: 'bf.x', map: 'zombie_theater', skipIntro: true }, signal());
    expect(first.fetched).toBe(first.total);
    expect(first.total).toBeGreaterThan(10);
    expect(kept.size).toBe(first.total);

    const askedBefore = asked.length;
    const warm = await prefetchSoloParts({ token: 'bf.x', map: 'zombie_theater', skipIntro: true }, signal());
    expect(warm).toEqual({ total: first.total, fetched: 0 });
    expect(asked).toHaveLength(askedBefore);
  });

  it('leaves out a part the game stored itself in the meantime', async () => {
    const lists = {
      game: ['default.xex', 'code_post_gfx.ff', 'common_zombie.ff', 'zombie_theater.ff', 'zombie_theater_load.bik', 'images_low.pak'].map((p) => file(p, MB)),
      update: ['patch.ff'].map((p) => file(p, 500)),
    };
    const kept = browser();
    const last = soloBootParts(lists, 'zombie_theater', { skipIntro: true }).at(-1);
    const asked = server(lists, (reply) => { kept.set(last.name, reply.clone()); return reply; });
    const got = await prefetchSoloParts({ token: 'bf.x', map: 'zombie_theater', skipIntro: true }, signal());
    expect(got.fetched).toBe(got.total - 1);
    expect(asked.some((line) => line.includes(last.path))).toBe(false);
  });
});
