import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PART_BYTES, mpBootParts, prefetchMapParts, prefetchSoloParts, pruneParts, soloBootParts } from '../../../backend/arcade/bo1_web/parts.mjs';

const MB = PART_BYTES;
const file = (path, size, sha256 = `sha-${path}`) => ({ path, size, sha256 });
function browser({ taken = false, quota = 11e9, room = Infinity } = {}) {
  const kept = new Map();
  const store = {
    keys: async () => [...kept.keys()].map((url) => ({ url })),
    put: async (url, reply) => {
      if (kept.size >= room) throw new DOMException('full', 'QuotaExceededError');
      kept.set(url, reply);
    },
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

function server(lists, spoil = (reply) => reply) {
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

const signal = () => new AbortController().signal;

describe('Black Ops map parts', () => {
  beforeEach(() => { browser(); });
  afterEach(() => { vi.unstubAllGlobals(); });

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
    expect(skipping.filter((p) => p.path === 'default.xex').map((p) => p.name)).toEqual([
      'https://bo1-range-cache.local/sha-default.xex/0-1048576',
      'https://bo1-range-cache.local/sha-default.xex/1048576-1048576',
    ]);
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

  const many = () => ({
    game: ['default.xex', 'code_post_gfx.ff', 'common_zombie.ff', 'zombie_theater.ff', 'zombie_theater_load.bik'].map((p) => file(p, 8 * MB)),
    update: [],
  });
  const load = () => prefetchSoloParts({ token: 'bf.x', map: 'zombie_theater' }, signal());

  it('stops when the storage is full, and counts only what it stored', async () => {
    const kept = browser({ room: 3 });
    const asked = server(many());
    expect(await load()).toEqual({ total: 40, fetched: 3 });
    expect(kept.size).toBe(3);
    expect(asked.length).toBeLessThan(10);
  });

  it.each([401, 403, 429])('stops when the server answers %i', async (status) => {
    browser();
    const asked = server(many(), () => new Response('', { status }));
    expect(await load()).toEqual({ total: 40, fetched: 0 });
    expect(asked).toHaveLength(4);
  });

  it('leaves the download to another tab that is already doing it', async () => {
    browser({ taken: true });
    const asked = server(many());
    expect(await load()).toEqual({ total: 0, fetched: 0 });
    expect(asked).toEqual([]);
  });

  describe('parts of older files', () => {
    const urls = { token: 'bf.x', gameUrl: 'https://api.example.test/arcade/bo1/fridge/game/', updateUrl: 'https://api.example.test/arcade/bo1/fridge/update/' };
    const part = (sha256) => `https://bo1-range-cache.local/${sha256}/0-1048576`;
    const fill = (kept) => ['new-game', 'new-update', 'old-game'].forEach((sha256) => kept.set(part(sha256), new Response('')));

    it('go once neither list has them', async () => {
      const kept = browser();
      fill(kept);
      kept.set('https://bo1-range-cache.local/something-else', new Response(''));
      server({ game: [file('a.ff', MB, 'new-game')], update: [file('b.ff', MB, 'new-update')] });
      expect(await pruneParts(urls)).toBe(1);
      expect([...kept.keys()]).toEqual([part('new-game'), part('new-update'), 'https://bo1-range-cache.local/something-else']);
    });

    it.each([
      ['a list is empty', { game: [file('a.ff', MB, 'new-game')], update: [] }],
      ['a file has no hash', { game: [file('a.ff', MB, 'new-game')], update: [file('b.ff', MB, '')] }],
    ])('stay when %s', async (_, lists) => {
      const kept = browser();
      fill(kept);
      server(lists);
      expect(await pruneParts(urls)).toBe(0);
      expect(kept.size).toBe(3);
    });

    it('stay when a list cannot be read', async () => {
      const kept = browser();
      fill(kept);
      vi.stubGlobal('fetch', vi.fn(async (url) => (url.includes('/update/') ? new Response('', { status: 503 }) : Response.json({ files: [file('a.ff', MB, 'new-game')] }))));
      expect(await pruneParts(urls)).toBe(0);
      expect(kept.size).toBe(3);
    });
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

  it('prefetches MP map parts from the shared file plan and reports real byte/block progress', async () => {
    const lists = {
      game: [
        'default_mp.xex', 'code_post_gfx_mp.ff', 'snd_dev.english.pak', 'snd_dev.all.pak',
        'ui_mp.ff', 'common_mp.ff', 'ui_viewer_mp.ff', 'mp_nuked.ff',
        'images_low.pak', 'snd.english.pak', 'snd.all.pak', 'images.pak',
      ].map((p) => file(p, MB)),
      update: ['default_mp.xexp', 'patch_mp.ff', 'img_patch.pak', 'patch_ui_mp.ff'].map((p) => file(p, 500)),
    };
    const parts = mpBootParts(lists, 'mp_nuked');
    expect(parts.some((p) => p.path === 'mp_nuked.ff')).toBe(true);
    expect(parts.some((p) => p.path === 'snd_dev.english.pak')).toBe(true);
    browser();
    server(lists);
    const updates = [];
    const res = await prefetchMapParts({
      token: 'bf.x',
      mode: 'mp',
      map: 'mp_nuked',
      onProgress: (info) => updates.push(info),
    }, signal());
    expect(res).toEqual({ total: parts.length, fetched: parts.length });
    expect(updates[0]).toMatchObject({ doneParts: 0, totalParts: parts.length, doneBytes: 0 });
    expect(updates.at(-1)).toMatchObject({ doneParts: parts.length, totalParts: parts.length, doneBytes: updates[0].totalBytes });
  });
});
