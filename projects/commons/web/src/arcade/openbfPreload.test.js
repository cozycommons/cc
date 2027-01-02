import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const page = readFileSync(resolve(process.cwd(), '../backend/arcade/openbf_web/cozy_openbf_preload.html'), 'utf8');
const script = /<script>([\s\S]*)<\/script>/.exec(page)[1];

const TICKET = `wl.${'a'.repeat(40)}.${'b'.repeat(22)}`;
const USER = '0b6f3f0e-1111-4222-8333-444455556666';
const GAME_LOCK = `openbf:${USER}`;
const ENGINE = [`/arcade/b/${'1'.repeat(64)}.wasm`, `/arcade/b/${'2'.repeat(64)}.js`];
const MIB = 1048576;
const sha = (data) => createHash('sha256').update(data).digest('hex');
const gone = () => Object.assign(new Error('gone'), { name: 'NotFoundError' });

/** A folder of the browser's private file system, in memory. */
class Folder {
  constructor() { this.entries = new Map(); }

  async getDirectoryHandle(name, { create } = {}) {
    if (!this.entries.has(name)) {
      if (!create) throw gone();
      this.entries.set(name, new Folder());
    }
    return this.entries.get(name);
  }

  async getFileHandle(name, { create } = {}) {
    if (!this.entries.has(name)) {
      if (!create) throw gone();
      this.entries.set(name, Buffer.alloc(0));
    }
    let home = this;
    let as = name;
    return {
      getFile: async () => ({ text: async () => home.entries.get(as).toString('utf8') }),
      createWritable: async () => {
        let data = Buffer.alloc(0);
        return {
          write: async (part) => { data = Buffer.from(part); },
          close: async () => { home.entries.set(as, data); },
          abort: async () => {},
        };
      },
      move: async (to, next) => {
        to.entries.set(next, home.entries.get(as));
        home.entries.delete(as);
        home = to;
        as = next;
      },
    };
  }

  async removeEntry(name) { if (!this.entries.delete(name)) throw gone(); }

  async* keys() {
    for (const key of Array.from(this.entries.keys())) yield key;
  }
}

/** The browser's locks. `others` are held by another tab. */
function lockManager(others = new Set()) {
  const held = new Map();
  const asked = [];
  return {
    others,
    asked,
    query: async () => ({
      held: [...[...others].map((name) => ({ name, clientId: 'other' })), ...[...held.keys()].map((name) => ({ name, clientId: 'me' }))],
    }),
    request: async (name, { ifAvailable, signal, steal }, run) => {
      if (ifAvailable && (signal || steal)) throw new TypeError('NotSupportedError');
      asked.push(name);
      if (others.has(name) || held.has(name)) {
        if (ifAvailable) return run(null);
        return new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
      }
      held.set(name, true);
      try { return await run({ name }); } finally { held.delete(name); }
    },
  };
}

const body = (name, size = 1000) => Buffer.alloc(size, name);
function library({ release = 1, size = 1000 } = {}) {
  const chunk = (id, kind, file = `${id}.pak`) => {
    const data = body(`${id}${release}`, size);
    return [{ id, kind, file, sha256: sha(data), size: data.length }, data];
  };
  const made = [chunk('core-a', 'core'), chunk('core-b', 'core'), chunk('bes2', 'map'), chunk('shared', 'map'), chunk('geo1', 'map')];
  const paks = { v: 1, build: `b${release}`, chunks: made.map(([item]) => item), maps: { bf1_bes2: ['bes2', 'shared'], bf1_geo1: ['geo1', 'shared'] } };
  const catalog = { v: 1, maps: [{ key: 'bf1_bes2', label: 'Bespin: Cloud City' }, { nothing: true }] };
  const files = new Map(made.map(([{ file }, data]) => [file, data]));
  files.set('paks.json', Buffer.from(JSON.stringify(paks)));
  files.set('catalog.json', Buffer.from(JSON.stringify(catalog)));
  return { paks, files };
}

/** The player's Fridge and the engine files behind it. `answer` can take a request over. */
function server(lib, answer = () => null) {
  const calls = [];
  const fetch = vi.fn(async (url, init = {}) => {
    calls.push({ url, init });
    const special = await answer(url, init);
    if (special) return special;
    if (ENGINE.includes(url)) return new Response('engine');
    const base = `/arcade/w/${TICKET}/data/maps`;
    if (url === `${base}.json`) {
      return Response.json({ fridge_available: true, files: [...lib.files].map(([name, data]) => ({ name, size: data.length, sha256: sha(data), url: `data/maps/${name}` })) });
    }
    if (url === `${base}/warm`) return Response.json({ items: JSON.parse(init.body).files.map((name) => ({ name, state: 'hot' })), missing: [] });
    const data = lib.files.get(url.slice(base.length + 1));
    return data ? new Response(data) : Response.json({}, { status: 404 });
  });
  const got = () => calls.map(({ url }) => url).filter((url) => url.includes('/data/maps/') && !url.endsWith('/warm')).map((url) => url.split('/').at(-1)).sort();
  return { fetch, calls, got };
}

function open({
  fetch, root = new Folder(), locks = lockManager(), search = '?map=bf1_bes2', referrer = 'https://cozycommons.dev/', framed = true,
  hash = `#${new URLSearchParams({ ticket: TICKET, user: USER, engine: ENGINE.join(',') })}`, free = 100 * 1024 * MIB,
}) {
  const posts = [];
  const handlers = {};
  const window = {
    location: { pathname: '/arcade/openbf/web/preload', search, hash },
    addEventListener: (type, run) => { handlers[type] = run; },
  };
  window.parent = framed ? { postMessage: (data, target) => posts.push({ data, target }) } : window;
  const history = { replaceState: vi.fn() };
  const navigator = { locks, storage: { getDirectory: async () => root, estimate: async () => ({ quota: free, usage: 0 }) } };
  new Function('window', 'document', 'history', 'navigator', 'fetch', script)(window, { referrer }, history, navigator, fetch);
  return { posts, handlers, history, root, locks, ended: () => vi.waitFor(() => expect(posts.at(-1)?.data.done).toBe(true), { timeout: 4000 }) };
}

const folderOf = (root) => root.entries.get('openbf');
const json = (root, name) => JSON.parse(folderOf(root).entries.get(name).toString());
const stored = (root) => [...folderOf(root).entries.get('paks').entries.keys()].sort();
const entry = ({ file, sha256, size }) => ({ file, sha256, size });
const BES2 = ['bes2.pak', 'core-a.pak', 'core-b.pak', 'shared.pak'];

afterEach(() => vi.useRealTimers());

describe('the hidden page that downloads a Battlefront map', () => {
  it('stores exactly what the game would have, and tells the lobby only sizes', async () => {
    const lib = library({ size: MIB });
    const { fetch, calls, got } = server(lib);
    const { posts, history, root, ended } = open({ fetch });
    await ended();

    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/arcade/openbf/web/preload?map=bf1_bes2');
    expect(json(root, 'paks.json')).toEqual(lib.paks);
    expect(json(root, 'catalog.json')).toEqual({ v: 1, maps: { bf1_bes2: { key: 'bf1_bes2', label: 'Bespin: Cloud City', name: 'Bespin: Cloud City' } } });
    const byId = Object.fromEntries(lib.paks.chunks.filter(({ id }) => id !== 'geo1').map((chunk) => [chunk.id, entry(chunk)]));
    expect(json(root, 'index.json')).toEqual({ v: 1, build: 'b1', source: 'fridge', paksSha256: sha(lib.files.get('paks.json')), chunks: byId });
    expect(stored(root)).toEqual(BES2);
    for (const name of BES2) expect(folderOf(root).entries.get('paks').entries.get(name).equals(lib.files.get(name))).toBe(true);
    expect(folderOf(root).entries.has('preload')).toBe(false);

    expect(posts.every(({ target }) => target === 'https://cozycommons.dev')).toBe(true);
    expect(posts.at(-1).data).toEqual({ type: 'cozy-openbf-preload', map: 'bf1_bes2', engineReady: true, cachedMb: 4, totalMb: 4, done: true });
    expect(JSON.stringify(posts)).not.toMatch(/wl\.|0b6f|sha|pak/);
    // The engine is asked for the way the game asks, so that the browser's cache answers the game.
    const engine = calls.filter(({ url }) => ENGINE.includes(url));
    expect(engine.map(({ url }) => url)).toEqual(ENGINE);
    expect(engine.every(({ init }) => !init.cache && !init.credentials && !init.headers)).toBe(true);
    expect(got()).toEqual([...BES2, 'catalog.json', 'paks.json'].sort());
  });

  it('downloads only what the next map adds', async () => {
    const lib = library();
    const root = new Folder();
    await open({ fetch: server(lib).fetch, root }).ended();
    const again = server(lib);
    await open({ fetch: again.fetch, root }).ended();
    expect(again.got()).toEqual([]);
    const next = server(lib);
    await open({ fetch: next.fetch, root, search: '?map=geo1' }).ended();
    expect(next.got()).toEqual(['geo1.pak']);
    expect(stored(root)).toEqual([...BES2, 'geo1.pak'].sort());
  });

  it('follows a new list of files the way the game does', async () => {
    const root = new Folder();
    await open({ fetch: server(library()).fetch, root }).ended();
    const old = library();
    const next = library({ release: 2 });
    // One file is the same in both.
    const kept = old.paks.chunks[0];
    next.paks.chunks[0] = kept;
    next.files.set(kept.file, old.files.get(kept.file));
    next.files.set('paks.json', Buffer.from(JSON.stringify(next.paks)));
    const { fetch, got } = server(next);
    await open({ fetch, root }).ended();
    expect(got()).toEqual(['bes2.pak', 'catalog.json', 'core-b.pak', 'paks.json', 'shared.pak']);
    expect(json(root, 'index.json')).toMatchObject({ build: 'b2', paksSha256: sha(next.files.get('paks.json')) });
    expect(folderOf(root).entries.get('paks').entries.get('bes2.pak').equals(next.files.get('bes2.pak'))).toBe(true);
  });

  it('keeps the list of a library that the player dropped in', async () => {
    const mine = library();
    const root = new Folder();
    const dir = await root.getDirectoryHandle('openbf', { create: true });
    dir.entries.set('paks.json', mine.files.get('paks.json'));
    dir.entries.set('index.json', Buffer.from(JSON.stringify({ v: 1, build: 'b1', source: 'local', paksSha256: null, chunks: {} })));
    const theirs = library();
    theirs.files.set('paks.json', Buffer.from(JSON.stringify({ ...theirs.paks, build: 'other' })));
    await open({ fetch: server(theirs).fetch, root }).ended();
    expect(json(root, 'paks.json')).toEqual(mine.paks);
    expect(json(root, 'index.json')).toMatchObject({ source: 'local', paksSha256: null, build: 'b1' });
    expect(stored(root)).toEqual(BES2);
  });

  it('never stores a file that is not what the list promises', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 200 });
    const lib = library();
    const bad = (url) => (url.endsWith('/bes2.pak') ? new Response(body('evil', 1000)) : null);
    const { root, posts, ended } = open({ fetch: server(lib, bad).fetch });
    await ended();
    expect(stored(root)).not.toContain('bes2.pak');
    expect(json(root, 'index.json').chunks).not.toHaveProperty('bes2');
    expect(posts.at(-1).data.cachedMb).toBeLessThanOrEqual(posts.at(-1).data.totalMb);

    const list = open({ fetch: server(lib, (url) => (url.endsWith('/paks.json') ? new Response('{}') : null)).fetch });
    await list.ended();
    expect(folderOf(list.root).entries.has('paks.json')).toBe(false);
  });

  it('touches nothing while the game is open in a tab, whoever plays', async () => {
    for (const name of [GAME_LOCK, 'openbf:guest']) {
      const { fetch } = server(library());
      const { root, posts, ended } = open({ fetch, locks: lockManager(new Set([name])) });
      await ended();
      expect(fetch).not.toHaveBeenCalled();
      expect(root.entries.size).toBe(0);
      expect(posts.at(-1).data.engineReady).toBe(false);
    }
  });

  it('stops before it writes when the game opens during a download', async () => {
    const locks = lockManager();
    const opens = (url) => { if (url.endsWith('/bes2.pak')) locks.others.add(GAME_LOCK); return null; };
    const { root, ended } = open({ fetch: server(library(), opens).fetch, locks });
    await ended();
    const index = json(root, 'index.json');
    expect(index.chunks).not.toHaveProperty('bes2');
    // Everything in the game's folder is in its index, so the game never sees half a file.
    expect(stored(root)).toEqual(Object.values(index.chunks).map(({ file }) => file).sort());
  });

  it('stops at once when the lobby removes it', async () => {
    const signals = [];
    const hang = (url, { signal }) => {
      if (!url.endsWith('.pak')) return null;
      signals.push(signal);
      return new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    };
    const { handlers, posts, root } = open({ fetch: server(library(), hang).fetch });
    await vi.waitFor(() => expect(signals).toHaveLength(4));
    const before = posts.length;
    handlers.pagehide();
    await new Promise((settle) => { setTimeout(settle, 30); });
    expect(signals).toHaveLength(4);
    expect(signals.every(({ aborted }) => aborted)).toBe(true);
    expect(posts).toHaveLength(before);
    expect(stored(root)).toEqual([]);
  });

  it('leaves 512 MB free, and files too big for memory to the game', async () => {
    const lib = library({ size: MIB });
    const full = server(lib);
    const { posts, ended } = open({ fetch: full.fetch, free: 514 * MIB + 5 });
    await ended();
    expect(full.got()).toEqual(['catalog.json', 'core-a.pak', 'core-b.pak', 'paks.json']);
    expect(posts.at(-1).data).toMatchObject({ cachedMb: 2, totalMb: 4, done: true });

    lib.paks.chunks[2].size = 97 * MIB;
    lib.files.set('paks.json', Buffer.from(JSON.stringify(lib.paks)));
    const big = server(lib);
    await open({ fetch: big.fetch }).ended();
    expect(big.got()).not.toContain('bes2.pak');
  });

  it('stores a file as big as the one all Battlefront II maps share', async () => {
    const lib = library();
    const data = Buffer.alloc(72 * MIB, 'shared');
    Object.assign(lib.paks.chunks[3], { size: data.length, sha256: sha(data) });
    lib.files.set('shared.pak', data);
    lib.files.set('paks.json', Buffer.from(JSON.stringify(lib.paks)));
    const { root, posts, ended } = open({ fetch: server(lib).fetch });
    await ended();
    expect(stored(root)).toEqual(BES2);
    expect(posts.at(-1).data.cachedMb).toBe(posts.at(-1).data.totalMb);
  });

  it('waits while the Fridge thaws, and gives up when its computer is off', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 200 });
    let cold = 2;
    const refusal = (code) => Response.json({ error: { code } }, { status: 503, headers: { 'Retry-After': '2' } });
    const thaws = (url) => (url.endsWith('/bes2.pak') && cold-- > 0 ? refusal('thawing') : null);
    const { root, ended } = open({ fetch: server(library(), thaws).fetch });
    await ended();
    expect(stored(root)).toEqual(BES2);

    const off = server(library(), (url) => (url.endsWith('/warm') ? refusal('node_offline') : null));
    await open({ fetch: off.fetch }).ended();
    expect(off.calls.filter(({ url }) => url.endsWith('/warm'))).toHaveLength(1);
    expect(off.got()).toEqual([]);
  });

  it('does nothing by itself or without a ticket, and answers only Commons pages', async () => {
    const { fetch } = server(library());
    const given = new URLSearchParams({ ticket: TICKET, user: USER });
    for (const options of [
      { framed: false }, { hash: '' }, { hash: '#ticket=wl.x&user=me' }, { hash: '', search: `?map=bf1_bes2&${given}` },
      { search: '' }, { search: '?map=../../x' }, { hash: `#${new URLSearchParams({ ticket: TICKET, user: 'a b' })}` },
    ]) expect(open({ fetch, ...options }).posts).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    for (const referrer of ['', 'https://cozycommons.dev.evil.test/', 'https://evilcozycommons.dev/', 'http://cozycommons.dev/']) {
      expect(open({ fetch, referrer }).posts).toEqual([]);
    }
    const local = open({ fetch, referrer: 'http://localhost:8080/' });
    await local.ended();
    expect(local.posts[0].target).toBe('http://localhost:8080');
  });

  it('asks only for engine files that are named after their contents', async () => {
    const { fetch, calls } = server(library());
    const engine = ['https://evil.test/x.js', '/arcade/v/1/assets/x.js', `/arcade/b/${'1'.repeat(64)}.html`, `/arcade/openbf/web/${'3'.repeat(64)}/cozy-openbf.js`, '//evil.test/arcade/b/x.js'].join(',');
    const { posts, ended } = open({ fetch, hash: `#${new URLSearchParams({ ticket: TICKET, user: USER, engine })}` });
    await ended();
    expect(calls.every(({ url }) => url.startsWith(`/arcade/w/${TICKET}/data/maps`))).toBe(true);
    expect(posts.at(-1).data.engineReady).toBe(false);
  });

  it('runs nothing and draws nothing', () => {
    for (const banned of ['innerHTML', 'WebAssembly', 'navigator.gpu', "}, '*')", 'eval(']) expect(page).not.toContain(banned);
  });
});
