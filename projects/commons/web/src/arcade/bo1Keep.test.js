import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KEEPING_LOCK, PLAYING_LOCK, keepFiles, start } from '../../../backend/arcade/bo1_web/keep.mjs';
import { KEEP_BYTES, PART_BYTES, bytesOf, knows, knowsMap, nameOf, partsFor, partsToDrop } from '../../../backend/arcade/bo1_web/parts.mjs';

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

function browser({ busy = [], quota = 11e9, holds = Infinity } = {}) {
  const kept = new Map();
  const store = {
    keys: async () => [...kept.keys()].map((url) => ({ url })),
    put: async (url, reply) => {
      if (kept.size >= holds) throw new DOMException('full', 'QuotaExceededError');
      kept.set(url, reply);
    },
    delete: async (url) => kept.delete(url),
  };
  vi.stubGlobal('caches', { open: async () => store });
  vi.stubGlobal('navigator', {
    storage: { estimate: async () => ({ quota, usage: 0 }) },
    locks: { request: vi.fn(async (name, options, work) => work(busy.includes(name) ? null : { name })) },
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

  const fill = (kept, count) => { for (let i = 0; i < count; i += 1) kept.set(nameOf('old', i * MB, MB), new Response('')); };

  it('makes way for a map, and stays under the limit', async () => {
    const kept = browser();
    fill(kept, 1600);
    server();
    expect(await keepFiles(want, signal(), () => {})).toBeTruthy();
    expect(bytesOf([...kept.keys()])).toBeLessThanOrEqual(KEEP_BYTES);
  });

  it('drops nothing while a game is open, and downloads nothing past the limit', async () => {
    const kept = browser({ busy: [PLAYING_LOCK] });
    fill(kept, 1425);
    const asked = server();
    await expect(keepFiles(want, signal(), () => {})).rejects.toThrow('a game is open');
    expect([kept.size, asked.length]).toEqual([1425, 0]);
  });

  it('stops dropping as soon as a game starts', async () => {
    const busy = [];
    const kept = browser({ busy });
    fill(kept, 1600);
    server();
    const { request } = navigator.locks;
    let asked = 0;
    navigator.locks.request = async (...args) => {
      if (args[0] === PLAYING_LOCK && ++asked === 4) busy.push(PLAYING_LOCK);
      return request(...args);
    };
    await expect(keepFiles(want, signal(), () => {})).rejects.toThrow('a game is open');
    expect(kept.size).toBe(1597);
  });

  it('still downloads while a game is open when there is room under the limit', async () => {
    browser({ busy: [PLAYING_LOCK] });
    server();
    expect(await keepFiles(want, signal(), () => {})).toBeTruthy();
  });

  it('leaves the files alone while another room is getting its map', async () => {
    browser({ busy: [KEEPING_LOCK] });
    server();
    const told = [];
    await start(want, (...args) => told.push(args));
    expect(told).toEqual([[null, undefined]]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops for good when the browser fills up part way', async () => {
    const kept = browser({ holds: 3 });
    const asked = server();
    const told = [];
    await start(want, (...args) => told.push(args));
    expect(told.at(-1)).toEqual([null, true]);
    expect(kept.size).toBe(3);
    expect(asked.length).toBeLessThan(10);
  });

  it('lets go at once when the map changes during the last look', async () => {
    const kept = browser();
    server();
    const store = await caches.open();
    const { keys } = store;
    let changed = null;
    const told = [];
    store.keys = async () => {
      const names = await keys();
      if (!changed && kept.size === partsFor(manifests(), 'mp', 'mp_nuked').length) changed = start({ ...want, map: 'mp_villa' }, (p) => told.push(p));
      return names;
    };
    await start(want, () => {});
    await vi.waitFor(() => expect(told.at(-1)).toBe(100));
    start({ ...want, map: 'mp_none' }, () => {});
    await changed;
  });

  it('hands over to the next map in the same room', async () => {
    const kept = browser();
    server();
    const first = [];
    const second = [];
    const one = start(want, (p) => first.push(p));
    const two = start({ ...want, map: 'mp_villa' }, (p) => second.push(p));
    await one;
    await vi.waitFor(() => expect(second.at(-1)).toBe(100));
    expect(first).toEqual([]);
    expect([...kept.keys()].some((name) => name.includes('mp_villa.ff'))).toBe(true);
    start({ ...want, map: 'mp_none' }, () => {});
    await two;
  });
});
