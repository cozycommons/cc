import { build } from 'esbuild';
import { Miniflare, Response, type ReplaceWorkersTypes, type Request } from 'miniflare';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import library from '../library.json';
import { networkOf } from '../src/identity.ts';
import type { LoopDO } from './fixture.ts';

type Loop = ReplaceWorkersTypes<DurableObjectNamespace<LoopDO>>;
type Call = { path: string; key: string | null; body: any };

const ann = '10000000-0000-4000-8000-00000000000a';
const bob = '10000000-0000-4000-8000-00000000000b';
const clip = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = Date.UTC(2026, 11, 28);
const jpeg = Uint8Array.from([255, 216, 255, 1, 2, 3]);

let runtime: Miniflare;
let keyless: Miniflare;
let namespace: Loop;
let loop: ReturnType<Loop['getByName']>;
let calls: Call[] = [];
let openai: (call: Call) => Response | Promise<Response> | undefined = () => undefined;

const says = (value: unknown) => Response.json({
  output: [{ type: 'message', content: [{ text: JSON.stringify(value) }] }],
});

/** Stands in for OpenAI: directs the first launch film, draws a tiny JPEG and speaks each line as its own bytes. */
function answer(call: Call): Response | Promise<Response> {
  const custom = openai(call);
  if (custom) return custom;
  if (call.path === '/v1/responses') return says({ films: [library[0]] });
  if (call.path === '/v1/images/generations') {
    return Response.json({ data: [{ b64_json: Buffer.from(jpeg).toString('base64') }] });
  }
  return new Response('mp3:' + call.body.input);
}

function start(script: string, key?: string) {
  return new Miniflare({
    cf: false,
    workers: [{
      config: {
        name: 'loop',
        compatibilityDate: '2026-12-01',
        compatibilityFlags: ['nodejs_compat'],
        manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm', contents: script } } },
        env: {
          LOOP: { type: 'durable-object', worker: 'loop', exportName: 'LoopDO' },
          ...(key && { OPENAI_API_KEY: { type: 'text' as const, value: key } }),
        },
        exports: { LoopDO: { type: 'durable-object', storage: 'sqlite' } },
      },
      dev: {
        outboundService: {
          type: 'fetcher',
          handler: async (request: Request) => {
            const url = new URL(request.url);
            if (url.origin !== 'https://api.openai.com') return new Response(null, { status: 599 });
            const call = { path: url.pathname, key: request.headers.get('Authorization'), body: await request.json() };
            calls.push(call);
            return answer(call);
          },
        },
      },
    }],
  });
}

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['tests/fixture.ts'], bundle: true, format: 'esm', write: false, external: ['cloudflare:workers', 'node:*'],
  });
  const script = bundle.outputFiles[0].text;
  // Pasting a secret often leaves a newline behind.
  runtime = start(script, 'test-key\n');
  keyless = start(script);
  await Promise.all([runtime.ready, keyless.ready]);
  namespace = (await runtime.getBindings<{ LOOP: Loop }>()).LOOP;
  loop = namespace.getByName('singleton');
}, 30_000);
afterAll(async () => { await Promise.all([runtime?.dispose(), keyless?.dispose()]); });
beforeEach(async () => {
  calls = [];
  openai = () => undefined;
  await loop.clear();
});

const as = (id: string, role = 'member') => ({ 'X-Commons-App-User': id, 'X-Commons-App-Role': role });
const get = (path: string, headers: Record<string, string> = {}, on = runtime) =>
  on.dispatchFetch('https://loop.test' + path, { headers });
const post = (body: unknown, headers: Record<string, string> = {}, on = runtime) => on.dispatchFetch('https://loop.test/api/feed', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const feed = async (headers: Record<string, string> = {}, query = ''): Promise<any> => (await get('/api/feed' + query, headers)).json();
const watch = (id: string, headers: Record<string, string>, value = 24_000) => post({ kind: 'watch', id, value }, headers);
const visitor = async () => {
  const cookie = (await get('/api/feed')).headers.get('Set-Cookie') ?? '';
  return { Cookie: cookie.split(';')[0] };
};

test('health routes report the Worker and only an identity the edge vouches for', async () => {
  const health = await get('/health');
  expect(await health.json()).toEqual({ ok: true, app: 'loop' });
  for (const [headers, user_id, role] of [
    [as(ann, 'owner'), ann, 'owner'], [{}, null, 'public'], [as(ann, 'public'), null, 'public'], [as('nobody'), null, 'public'],
  ] as const) {
    const response = await get('/api/loop/health', { ...headers });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ok', user_id, role });
  }
  expect((await get('/api/unknown')).status).toBe(404);
  expect((await runtime.dispatchFetch('https://loop.test/api/feed', { method: 'PUT' })).status).toBe(405);
});

test('a new visitor gets the whole launch library in order and a private cookie', async () => {
  const response = await get('/api/feed');
  expect(response.headers.get('Set-Cookie')).toMatch(
    /^__Host-loop-viewer=[0-9a-f-]{36}; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=31536000$/);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  const data: any = await response.json();
  expect(data.feed.map((film: any) => film.id)).toEqual(library.map((film) => film.id));
  expect(data.feed[0]).toMatchObject({ ...library[0], personal: false, liked: false, saved: false, watched: null, likes: 0, saves: 0 });
  expect(data).toMatchObject({ previous: [], account: null, generation: true });

  const known = await get('/api/feed', { Cookie: `other=1; __Host-loop-viewer=${ann}` });
  expect(known.headers.get('Set-Cookie')).toBeNull();
  const signedIn = await get('/api/feed', as(ann));
  expect(signedIn.headers.get('Set-Cookie')).toBeNull();
  expect(await signedIn.json()).toMatchObject({ account: ann });
});

test('watching moves a film to history and steers what comes next', async () => {
  const me = as(ann);
  const [liked, skipped] = library;
  expect((await watch(liked.id, me)).status).toBe(200);
  await watch(liked.id, me, 5);
  await post({ kind: 'liked', id: liked.id, value: true }, me);
  await watch(skipped.id, me, 0);
  const data = await feed(me);
  expect(data.previous.map((film: any) => [film.id, film.watched, film.liked])).toEqual([[skipped.id, 0, false], [liked.id, 24_000, true]]);
  expect(data.feed).toHaveLength(library.length - 2);
  // Films like the one they loved should come, on average, ahead of films like the one they skipped.
  // Ranking is partly random, so this looks at ten feeds.
  const feeds = await Promise.all(Array.from({ length: 10 }, () => feed(me)));
  const places = (lead: string) => feeds.flatMap(({ feed: films }) =>
    films.flatMap((film: any, index: number) => film.lead === lead ? [index] : []));
  const mean = (list: number[]) => list.reduce((sum, value) => sum + value, 0) / list.length;
  expect(liked.lead).not.toBe(skipped.lead);
  expect(mean(places(liked.lead))).toBeLessThan(mean(places(skipped.lead)));
});

test('likes and saves are counted across viewers and can be undone', async () => {
  const guest = await visitor();
  const { id } = library[3];
  await post({ kind: 'liked', id, value: true }, as(ann));
  await post({ kind: 'liked', id, value: true }, guest);
  await post({ kind: 'saved', id, value: true }, guest);
  const find = async (headers: Record<string, string>) => (await feed(headers)).feed.find((film: any) => film.id === id);
  expect(await find(as(ann))).toMatchObject({ liked: true, saved: false, likes: 2, saves: 1 });
  await post({ kind: 'liked', id, value: false }, guest);
  expect(await find(guest)).toMatchObject({ liked: false, saved: true, likes: 1, saves: 1 });
});

test('viewers cannot reach each other, even with a cookie that copies a user ID', async () => {
  await watch(library[0].id, as(ann));
  await loop.saveSized('user:' + ann, clip(1), { image: 4 }, NOW);
  for (const headers of [as(bob), { Cookie: `__Host-loop-viewer=${ann}` }, as(ann, 'public')]) {
    const data = await feed(headers);
    expect(data.previous).toEqual([]);
    expect(data.feed.some((film: any) => film.id === clip(1))).toBe(false);
  }
  const mine = await feed(as(ann));
  expect(mine.previous).toHaveLength(1);
  expect(mine.feed.find((film: any) => film.id === clip(1))).toMatchObject({ personal: true });
  // A share link is how someone else sees it.
  const shared = await feed(as(bob), '?clip=' + clip(1));
  expect(shared.shared).toMatchObject({ id: clip(1), personal: true, liked: false });
});

test('a page opened for another account cannot act for this one', async () => {
  const like = { kind: 'liked', id: library[0].id, value: true };
  expect((await post(like, { ...as(ann), 'X-Loop-Account': bob })).status).toBe(409);
  expect((await post(like, { ...as(ann), 'X-Loop-Account': 'anonymous' })).status).toBe(409);
  expect((await post(like, { 'X-Loop-Account': ann })).status).toBe(409);
  expect(await loop.sql('SELECT * FROM loop_views')).toEqual([]);
  expect((await post(like, { ...as(ann), 'X-Loop-Account': ann })).status).toBe(200);
  expect((await post(like, { 'X-Loop-Account': 'anonymous' })).status).toBe(200);
});

test('bad requests are refused before they reach storage', async () => {
  const { id } = library[0];
  for (const body of [
    '{', '[]', 'null', { kind: 'watch', id, value: 72_001 }, { kind: 'watch', id, value: 1.5 }, { kind: 'liked', id, value: 1 },
    { kind: 'owner', id, value: true }, { kind: 'liked', id: "x' OR 1", value: true }, { kind: 'generate', note: ' ' },
    { kind: 'generate', note: 7 }, { kind: 'generate', note: 'x'.repeat(241) },
  ]) expect((await post(body, as(ann))).status, JSON.stringify(body)).toBe(400);
  expect((await post({ kind: 'liked', id: clip(9), value: true }, as(ann))).status).toBe(404);
  expect((await post('{}', { 'Content-Type': 'text/plain' })).status).toBe(415);
  expect((await post({ kind: 'generate', note: 'x'.repeat(3000) })).status).toBe(413);
  expect((await get('/api/feed?image=../secret')).status).toBe(400);
  expect((await get('/api/feed?voice=' + clip(9))).status).toBe(404);
  expect(await loop.sql('SELECT * FROM loop_views')).toEqual([]);
  expect(calls).toEqual([]);
});

test('without an OpenAI key the launch library plays and generation says it is unavailable', async () => {
  const first = await get('/api/feed', as(ann), keyless);
  const data: any = await first.json();
  expect(data.generation).toBe(false);
  expect(data.feed).toHaveLength(library.length);
  expect((await post({ kind: 'watch', id: library[0].id, value: 10 }, as(ann), keyless)).status).toBe(200);
  for (const body of [{ kind: 'generate' }, { kind: 'generate', note: 'a heist' }]) {
    const response = await post(body, as(ann), keyless);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ films: [], unavailable: true });
  }
  expect(calls).toEqual([]);
});

test('a request makes one film with OpenAI and stores its art and separate spoken lines', async () => {
  await watch(library[1].id, as(ann));
  const response = await post({ kind: 'generate', note: ' a heist ' }, as(ann));
  expect(response.status).toBe(200);
  const { films }: any = await response.json();
  expect(films).toHaveLength(1);
  const [film] = films;
  expect(film).toMatchObject({ title: library[0].title, personal: true, photo: true, narrated: true });
  expect(film.id).toMatch(/^[0-9a-f-]{36}$/);

  expect(new Set(calls.map((call) => call.key))).toEqual(new Set(['Bearer test-key']));
  const brief = calls.find((call) => call.path === '/v1/responses')?.body.input;
  expect(brief).toContain('a heist');
  expect(brief).toContain(library[1].title);
  const image = calls.find((call) => call.path === '/v1/images/generations')?.body;
  expect(image).toMatchObject({ output_format: 'jpeg', output_compression: 75 });
  const lines = calls.filter((call) => call.path === '/v1/audio/speech');
  expect(lines.map((call) => call.body.response_format)).toEqual(Array(6).fill('mp3'));

  const art = await get('/api/feed?image=' + film.id);
  expect(art.headers.get('Content-Type')).toBe('image/jpeg');
  expect(new Uint8Array(await art.arrayBuffer())).toEqual(jpeg);
  const voice = await get('/api/feed?voice=' + film.id);
  expect(voice.headers.get('Content-Type')).toBe('audio/mpeg');
  const bytes = await voice.arrayBuffer();
  let end = 0;
  const spoken = film.voiceBytes.map((length: number) => new TextDecoder().decode(bytes.slice(end, end += length)));
  expect(spoken).toEqual(library[0].shots.map((shot) => 'mp3:' + shot[0]));
  expect(end).toBe(bytes.byteLength);
  expect((await feed(as(ann))).feed.some((entry: any) => entry.id === film.id)).toBe(true);
});

test('the feed still answers while OpenAI is slow', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let asked = () => {};
  const waiting = new Promise<void>((resolve) => { asked = resolve; });
  openai = (call) => {
    if (call.path !== '/v1/responses') return undefined;
    asked();
    return held.then(() => says({ films: [library[0]] }));
  };
  const making = post({ kind: 'generate', note: 'slow' }, as(ann));
  await waiting;
  expect((await feed(as(bob))).feed).toHaveLength(library.length);
  expect((await watch(library[0].id, as(bob))).status).toBe(200);
  release();
  expect(((await (await making).json()) as any).films).toHaveLength(1);
});

test('a failed director, image or voice never stores a broken film', async () => {
  const fail = (path: string) => (call: Call) =>
    call.path === path ? new Response('no', { status: 500 }) : undefined;
  openai = fail('/v1/responses');
  expect((await post({ kind: 'generate', note: 'one' }, as(ann))).status).toBe(503);
  openai = (call) => call.path === '/v1/responses' ? says({ films: [{ title: 'broken' }] }) : undefined;
  expect(await (await post({ kind: 'generate', note: 'two' }, as(bob))).json()).toEqual({ films: [], delayed: true });
  openai = fail('/v1/images/generations');
  expect(await (await post({ kind: 'generate', note: 'three' }, await visitor())).json()).toEqual({ films: [], delayed: true });
  expect(await loop.sql('SELECT id FROM loop_films')).toEqual([]);
  openai = fail('/v1/audio/speech');
  const silent: any = await (await post({ kind: 'generate', note: 'four' }, await visitor())).json();
  expect(silent.films[0]).toMatchObject({ photo: true, narrated: false });
  expect((await get('/api/feed?voice=' + silent.films[0].id)).status).toBe(404);
});

test('films are made ahead only for someone who has watched something and is running low', async () => {
  expect(await (await post({ kind: 'generate' }, as(ann))).json()).toEqual({ films: [] });
  await watch(library[0].id, as(ann));
  for (let n = 0; n < 6; n++) await loop.saveSized('user:' + ann, clip(n), {}, NOW);
  expect(await (await post({ kind: 'generate' }, as(ann))).json()).toEqual({ films: [] });
  expect(calls).toEqual([]);
  await watch(clip(0), as(ann));
  expect(((await (await post({ kind: 'generate' }, as(ann))).json()) as any).films).toHaveLength(1);
  // The new film refills the reserve. Running low again, the same viewer still has to wait a few seconds.
  await watch(clip(1), as(ann));
  expect(await (await post({ kind: 'generate' }, as(ann))).json()).toEqual({ films: [], busy: true });
});

test('two requests at the same moment cannot take one slot', async () => {
  const states = await Promise.all([1, 2, 3].map(() => loop.reserve('user:' + ann, 'now', 'home', NOW).then((slot) => slot.state)));
  expect(states.sort()).toEqual(['busy', 'busy', 'ready']);
  expect(await loop.sql('SELECT note FROM loop_notes')).toHaveLength(1);
});

test('generation limits hold per minute, viewer, network and day', async () => {
  type Attempt = [string, string | null, string, number];
  const ready = async (attempts: Attempt[]) => (await loop.reserveMany(attempts)).filter((state) => state === 'ready').length;
  const make = (count: number, attempt: (n: number) => Attempt) => Array.from({ length: count }, (_, n) => attempt(n));
  const MINUTE = 60_000;

  expect(await ready(make(20, (n) => [`v${n}`, 'x', `net${n}`, NOW]))).toBe(12);
  await loop.clear();
  expect(await ready(make(20, (n) => [`v${n}`, 'x', 'home', NOW]))).toBe(8);
  await loop.clear();
  expect(await ready([['v', 'x', 'home', NOW], ['v', 'x', 'home', NOW + 6_999], ['v', 'x', 'home', NOW + 7_000]])).toBe(2);
  await loop.clear();
  expect(await ready(make(70, (n) => ['v', 'x', `net${n}`, NOW + n * 10_000]))).toBe(60);
  await loop.clear();
  expect(await ready(make(130, (n) => [`v${n}`, 'x', 'home', NOW + n * MINUTE]))).toBe(120);
  await loop.clear();
  expect(await ready(make(240, (n) => [`v${n}`, 'x', `net${n}`, NOW + n * MINUTE]))).toBe(220);
  // The day's budget comes back once those jobs are a day old, and old jobs are not kept.
  expect(await ready([['later', 'x', 'net', NOW + 2 * 24 * 60 * MINUTE]])).toBe(1);
  expect(await loop.sql('SELECT viewer FROM loop_jobs')).toEqual([{ viewer: 'later' }]);
});

test('300 films a day is the most that both kinds of request can make together', async () => {
  await loop.sql(`WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 299)
    INSERT INTO loop_jobs (viewer, network, manual, created) SELECT 'v' || i, 'n' || i, i % 2, ? FROM n`, NOW - 3_600_000);
  expect(await loop.reserveMany([['a', 'x', 'a', NOW], ['b', 'x', 'b', NOW]])).toEqual(['ready', 'busy']);
});

test('the network address is hashed, and one IPv6 customer is one network', async () => {
  await post({ kind: 'generate', note: 'x' }, { ...as(ann), 'CF-Connecting-IP': '203.0.113.9' });
  const [{ network }] = await loop.sql('SELECT network FROM loop_jobs');
  expect(network).toMatch(/^[0-9a-f]{64}$/);
  const at = (address: string) => networkOf(new Headers({ 'CF-Connecting-IP': address }));
  expect(at('2001:db8:0:1::5')).toBe(at('2001:0db8:0000:0001:ffff:1:2:3'));
  expect(at('2001:db8:0:2::5')).not.toBe(at('2001:db8:0:1::5'));
  expect(at('2001:db8::1')).toBe('2001:db8:0:0');
  expect(at('::1')).toBe('0:0:0:0');
  expect(networkOf(new Headers())).toBe('unknown');
});

const stored = async () => (await loop.sql('SELECT id FROM loop_films ORDER BY id')).map((row) => row.id);

test('a new film pushes out the oldest one nobody kept, with its media and views', async () => {
  await loop.setLimits({ films: 3 });
  for (let n = 0; n < 3; n++) await loop.saveSized('user:' + ann, clip(n), { image: 10, voice: 10 }, NOW + n);
  await post({ kind: 'saved', id: clip(0), value: true }, as(bob));
  await watch(clip(1), as(ann));
  await loop.saveSized('user:' + ann, clip(3), { image: 10 }, NOW + 3);
  expect(await stored()).toEqual([clip(0), clip(2), clip(3)]);
  expect(await loop.sql('SELECT DISTINCT clip FROM loop_media ORDER BY clip')).toEqual([0, 2, 3].map((n) => ({ clip: clip(n) })));
  expect(await loop.sql('SELECT clip FROM loop_views')).toEqual([{ clip: clip(0) }]);
});

test('the media cap counts bytes, and wins even when every film is kept', async () => {
  await loop.setLimits({ mediaBytes: 100 });
  await loop.saveSized('user:' + ann, clip(0), { image: 40, voice: 10 }, NOW);
  await loop.saveSized('user:' + ann, clip(1), { image: 50 }, NOW + 1);
  expect(await stored()).toEqual([clip(0), clip(1)]);
  for (const n of [0, 1]) await post({ kind: 'liked', id: clip(n), value: true }, as(ann));
  await loop.saveSized('user:' + ann, clip(2), { image: 50 }, NOW + 2);
  expect(await stored()).toEqual([clip(1), clip(2)]);
});

test('the real caps hold 100 MiB of the largest films', async () => {
  for (let n = 0; n < 60; n++) await loop.saveSized('user:' + ann, clip(n), { image: 1_900_000 }, NOW + n);
  const [{ bytes, films }] = await loop.sql('SELECT sum(size) AS bytes, count(*) AS films FROM loop_media');
  expect(bytes).toBeLessThanOrEqual(100 * 1024 * 1024);
  expect(films).toBe(55);
  expect(await stored()).toContain(clip(59));
}, 30_000);

test('visitors cannot grow the reaction or note tables without limit, or push out signed-in likes', async () => {
  await loop.setLimits({ views: 10, notes: 3 });
  await post({ kind: 'liked', id: library[0].id, value: true }, as(ann));
  for (let n = 0; n < 25; n++) await loop.react('anon:' + n, 'net' + n, { id: library[1].id, kind: 'liked', value: true }, NOW + n);
  const rows = await loop.sql('SELECT viewer FROM loop_views ORDER BY updated');
  expect(rows.length).toBeLessThanOrEqual(10);
  expect(rows.map((row) => row.viewer)).toContain('user:' + ann);
  expect(rows.map((row) => row.viewer)).toContain('anon:24');
  await loop.reserveMany([1, 2, 3, 4, 5].map((n) => ['v' + n, 'note ' + n, 'net' + n, NOW]));
  expect((await loop.sql('SELECT note FROM loop_notes')).map((row) => row.note)).toEqual(['note 3', 'note 4', 'note 5']);
});

/** A reaction table just under its cap, so adding one more does not trim it. */
const fill = () => loop.sql(`WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 19900)
  INSERT INTO loop_views (viewer, clip, watched, liked, saved, updated)
  SELECT 'anon:' || i, 'loop' || (100 + i % 63), 1, 1, i % 2, i FROM n`);

test('a full reaction table is never read whole by a feed, a wake or an eviction', async () => {
  await loop.setLimits({ films: 3 });
  for (let n = 0; n < 3; n++) await loop.saveSized('user:' + ann, clip(n), { image: 10 }, NOW + n);
  await watch(clip(0), as(ann));
  await fill();
  const totals = await loop.sql('SELECT clip, likes, saves FROM loop_totals ORDER BY clip');
  expect(totals).toEqual(await loop.sql(`SELECT clip, sum(liked) AS likes, sum(saved) AS saves FROM loop_views
    WHERE liked OR saved GROUP BY clip ORDER BY clip`));
  expect(await loop.sql('SELECT views FROM loop_meta')).toEqual(await loop.sql('SELECT count(*) AS views FROM loop_views'));

  await loop.rowsRead();
  expect((await feed()).feed[0].likes).toBeGreaterThan(300);
  expect(await loop.rowsRead()).toBeLessThan(500);

  await loop.saveSized('user:' + ann, clip(3), { image: 10 }, NOW + 3);
  expect(await loop.rowsRead()).toBeLessThan(100);
  expect(await stored()).toEqual([clip(1), clip(2), clip(3)]);
  expect(await loop.sql('SELECT * FROM loop_views WHERE clip = ?', clip(0))).toEqual([]);

  await expect(loop.crash()).rejects.toThrow();
  loop = namespace.getByName('singleton');
  expect((await watch(library[0].id, as(bob))).status).toBe(200);
  expect(await loop.rowsRead()).toBeLessThan(100);
}, 30_000);

test('totals and the stored count follow every way a reaction can change or go', async () => {
  const total = async () => (await loop.sql('SELECT likes, saves FROM loop_totals WHERE clip = ?', library[0].id))[0];
  const send = (kind: string, value: unknown, who = ann) => post({ kind, id: library[0].id, value }, as(who));
  for (const [kind, value] of [['watch', 5], ['liked', true], ['liked', true], ['saved', true], ['watch', 9]] as const) await send(kind, value);
  await send('liked', true, bob);
  expect(await total()).toEqual({ likes: 2, saves: 1 });
  await send('liked', false);
  await send('liked', false);
  expect(await total()).toEqual({ likes: 1, saves: 1 });
  expect(await loop.sql('SELECT views FROM loop_meta')).toEqual([{ views: 2 }]);
  // Trimming takes likes off the totals too.
  await loop.setLimits({ views: 10 });
  for (let n = 0; n < 9; n++) await loop.react('anon:' + n, 'net' + n, { id: library[0].id, kind: 'liked', value: true }, NOW + n);
  const [{ views }] = await loop.sql('SELECT views FROM loop_meta');
  expect(views).toBe(9);
  expect(await total()).toEqual((await loop.sql('SELECT sum(liked) AS likes, sum(saved) AS saves FROM loop_views'))[0]);
});

test('visitors on one network share a reaction allowance, and signed-in viewers have their own', async () => {
  const like = (viewer: string, network: string, now: number) =>
    loop.react(viewer, network, { id: library[0].id, kind: 'liked', value: true }, now);
  const saved = async (count: number, attempt: (n: number) => ReturnType<typeof like>) =>
    (await Promise.all(Array.from({ length: count }, (_, n) => attempt(n)))).filter((outcome) => outcome === 'saved').length;
  expect(await saved(310, (n) => like('anon:' + n, 'cafe', NOW))).toBe(300);
  expect(await like('anon:other', 'home', NOW)).toBe('saved');
  expect(await saved(310, () => like('user:' + ann, 'cafe', NOW))).toBe(300);
  expect(await like('anon:1', 'cafe', NOW + 600_000)).toBe('saved');
  for (let slot = 2; slot < 9; slot++) await saved(300, (n) => like('anon:' + n, 'cafe', NOW + slot * 600_000));
  expect(await loop.sql('SELECT max(today) AS most FROM loop_rates')).toEqual([{ most: 2_000 }]);
  expect(await like('anon:1', 'cafe', NOW + 10 * 600_000)).toBe('limited');
  expect(await like('anon:1', 'cafe', NOW + 86_400_000)).toBe('saved');
  expect(await loop.sql('SELECT count(*) AS keys FROM loop_rates')).toEqual([{ keys: 1 }]);
}, 30_000);

test('the Worker says when a viewer has reacted too much', async () => {
  const day = Math.floor(Date.now() / 86_400_000);
  await loop.sql('INSERT INTO loop_rates (key, slot, used, day, today) VALUES (?, 0, 0, ?, 2000)', 'user:' + ann, day);
  expect((await watch(library[0].id, as(ann))).status).toBe(429);
  expect((await watch(library[0].id, as(bob))).status).toBe(200);
});

test('every saved film is returned, however many there are', async () => {
  for (let n = 0; n < 199; n++) await loop.saveSized('user:' + (n < 101 ? bob : ann), clip(n), {}, NOW + n);
  await loop.sql(`INSERT INTO loop_views (viewer, clip, saved, updated)
    SELECT ?, id, 1, 0 FROM loop_films WHERE owner = ?`, 'user:' + ann, 'user:' + bob);
  const { feed: films } = await feed(as(ann));
  expect(films.filter((film: any) => film.saved)).toHaveLength(101);
  expect(films.filter((film: any) => film.personal && !film.saved)).toHaveLength(98);
});

test('liking a film without watching anything does not start automatic films', async () => {
  await post({ kind: 'liked', id: library[0].id, value: true }, as(ann));
  await post({ kind: 'saved', id: library[1].id, value: true }, as(ann));
  expect(await (await post({ kind: 'generate' }, as(ann))).json()).toEqual({ films: [] });
  expect(calls).toEqual([]);
});

test('a watched film goes before an older one its owner has not seen', async () => {
  await loop.setLimits({ films: 3 });
  for (let n = 0; n < 3; n++) await loop.saveSized('user:' + ann, clip(n), {}, NOW + n);
  await watch(clip(1), as(ann));
  await watch(clip(0), as(bob));
  await loop.saveSized('user:' + ann, clip(3), {}, NOW + 3);
  expect(await stored()).toEqual([clip(0), clip(2), clip(3)]);
});

test('a job that OpenAI refused leaves the daily budget but still counts toward bursts', async () => {
  const jobs = async () => (await loop.sql('SELECT unspent FROM loop_jobs')).map((row) => row.unspent);
  const failing = (status: number, path = '/v1/responses') => (call: Call) =>
    call.path === path ? new Response('no', { status }) : undefined;
  for (const status of [401, 429, 503]) {
    await loop.clear();
    openai = failing(status);
    expect((await post({ kind: 'generate', note: 'x' }, as(ann))).status).toBe(503);
    expect(await jobs()).toEqual([1]);
    expect(await (await post({ kind: 'generate', note: 'x' }, as(ann))).json()).toEqual({ films: [], busy: true });
  }
  // Later failures, unusable answers and anything after paid research may have cost money.
  for (const [note, respond] of [
    ['x', failing(500, '/v1/images/generations')],
    ['x', (call: Call) => call.path === '/v1/responses' ? says({ films: [] }) : undefined],
    ['look up this slang', (call: Call) => call.path !== '/v1/responses' ? undefined
      : call.body.tools ? says('notes') : new Response('no', { status: 500 })],
  ] as const) {
    await loop.clear();
    openai = respond;
    await post({ kind: 'generate', note }, as(ann));
    expect(await jobs(), note).toEqual([0]);
  }
});

test('an outage cannot use up the day, and its jobs are not kept', async () => {
  await loop.sql(`WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400)
    INSERT INTO loop_jobs (viewer, network, manual, created, unspent) SELECT 'v', 'n', 1, ?, 1 FROM n`, NOW - 120_000);
  expect(await loop.reserveMany([['v', 'x', 'n', NOW]])).toEqual(['ready']);
  expect(await loop.sql('SELECT count(*) AS jobs FROM loop_jobs')).toEqual([{ jobs: 1 }]);
  await loop.sql('UPDATE loop_jobs SET unspent = 1');
  await loop.sql(`WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 11)
    INSERT INTO loop_jobs (viewer, network, manual, created, unspent) SELECT 'v' || i, 'n' || i, 1, ?, 1 FROM n`, NOW);
  expect(await loop.reserveMany([['new', 'x', 'new', NOW + 1]])).toEqual(['busy']);
});

test('only the singleton object answers', async () => {
  const other = namespace.getByName('user:' + ann);
  for (const attempt of [
    () => other.library('v', null), () => other.react('v', 'n', { id: 'loop100', kind: 'watch', value: 1 }),
    () => other.reserve('v', null, 'n'), () => other.save('v', clip(1), '{}', {}), () => other.media(clip(1), 'image'),
    () => other.markUnspent(1),
  ]) await expect(attempt()).rejects.toThrow('Not the Loop object.');
});
