import { build } from 'esbuild';
import parity from './roast-parity.json';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, test } from 'vitest';

const first = '5196cf24-ee3c-4d2e-818a-cc6c3a71732e';
const second = 'c9a1349d-269c-4395-8021-472e78fc82c4';
const legacyUser = '7077e4ec-d073-4932-88bf-65b49fe37d41';
const id = '2e4e2765-5a62-4191-a637-2ace357c50af';
const endpoint = '/api/chefs/cooks';
const oven = `${endpoint}?equipment=oven:still`;
const cook = { id, equipment: 'oven:still', technique: 'roast', started_at: '2026-12-01T12:00:00.000Z', setup: { fan: false }, readings: [[0, 4], [10, 19], [25, 45]] };
let runtime: Miniflare;

const storage = (name: string) => runtime.unsafeGetDurableObjectStorage('chefs', 'ChefsDO', { name });
const testCookId = (sequence: number) => `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
const workerOptions = (contents: string): ConstructorParameters<typeof Miniflare>[0] => ({
  cf: false, unsafeInspectDurableObjects: true, workers: [{ config: {
    name: 'chefs', compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm', contents } } },
    env: { CHEFS: { type: 'durable-object', worker: 'chefs', exportName: 'ChefsDO' } },
    exports: { ChefsDO: { type: 'durable-object', storage: 'sqlite' } },
  } }],
});

beforeAll(async () => {
  const bundling = { bundle: true, format: 'esm', write: false, external: ['cloudflare:workers', 'node:*'] } satisfies Parameters<typeof build>[0];
  const [previous, current] = await Promise.all([
    build({ ...bundling, stdin: { resolveDir: process.cwd(), contents: `
import { sqliteObject } from '@cozy/app/worker';
export class ChefsDO extends sqliteObject({ schema: \`
  CREATE TABLE cooks (id TEXT PRIMARY KEY, equipment TEXT NOT NULL, started_at TEXT NOT NULL, cook TEXT NOT NULL);
  CREATE INDEX cooks_latest ON cooks (equipment, started_at DESC, id DESC);
\` }) {}
export default { fetch: () => new Response(null, { status: 404 }) };
` } }),
    build({ ...bundling, entryPoints: ['src/worker.ts'] }),
  ]);
  runtime = new Miniflare(workerOptions(previous.outputFiles[0].text));
  const legacy = await storage(`user:${legacyUser}`);
  await legacy.exec(`
    WITH RECURSIVE seed(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seed WHERE n < 101),
      fixtures AS (SELECT printf('00000000-0000-4000-8000-%012d', n) AS id FROM seed)
    INSERT INTO cooks SELECT id, ?, ?, json_set(?, '$.id', id) FROM fixtures
  `, cook.equipment, cook.started_at, JSON.stringify(cook));
  await runtime.setOptions(workerOptions(current.outputFiles[0].text));
}, 15_000);
afterAll(async () => { await runtime?.dispose(); });

const request = (path: string, user?: string, method = 'GET', payload?: unknown, role = 'member') => runtime.dispatchFetch(
  new URL(path, 'https://chefs.test'), { method,
    ...(user ? { headers: { 'X-Commons-App-User': user, 'X-Commons-App-Role': role } } : {}),
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  },
);

test('guests and malformed edge identity cannot access cooks', async () => {
  expect(await (await request('/api/chefs/health')).json()).toEqual({ user: null, role: 'public' });
  expect((await request(oven)).status).toBe(401);
  expect((await request(oven, 'bad-id')).status).toBe(401);
  expect((await request(oven, first, 'DELETE', undefined, 'public')).status).toBe(401);
  const namespace = await runtime.getDurableObjectNamespace('CHEFS');
  const singleton = namespace.get(namespace.idFromName('singleton'));
  expect((await singleton.fetch(`https://chefs.test${oven}`)).status).toBe(401);
  expect((await singleton.fetch(`https://chefs.test${oven}`, { headers: { 'X-Commons-App-User': 'bad-id' } })).status).toBe(401);
});

test('saved cooks are private, idempotent and deletable per oven', async () => {
  expect((await request(`${endpoint}/${id}`, first, 'PUT', cook)).status).toBe(204);
  expect((await request(`${endpoint}/${id}`, first, 'PUT', { ...cook, readings: [] })).status).toBe(204);
  const own = await request(oven, first);
  expect(own.headers.get('cache-control')).toBe('private, no-store');
  expect(await own.json()).toEqual([cook]);
  expect(await (await request(oven, second)).json()).toEqual([]);
  const otherCook = { ...cook, readings: [] };
  expect((await request(`${endpoint}/${id}`, second, 'PUT', otherCook)).status).toBe(204);
  expect(await (await request(oven, second)).json()).toEqual([otherCook]);
  expect((await request(oven, second, 'DELETE')).status).toBe(204);
  expect(await (await request(oven, second)).json()).toEqual([]);
  expect(await (await request(oven, first)).json()).toEqual([cook]);
  expect((await request(oven, first, 'DELETE')).status).toBe(204);
  expect(await (await request(oven, first)).json()).toEqual([]);
});

test('an account switch cannot save a stale browser cook to the new account', async () => {
  const response = await runtime.dispatchFetch(`https://chefs.test${endpoint}/${id}`, {
    method: 'PUT',
    headers: { 'X-Commons-App-User': second, 'X-Commons-App-Role': 'member', 'X-Chefs-Account': first },
    body: JSON.stringify(cook),
  });
  expect(response.status).toBe(409);
  expect(await (await request(oven, second)).json()).toEqual([]);
});

test('invalid cook writes leave SQLite unchanged', async () => {
  expect((await request(`${endpoint}/${id}`, second, 'PUT', { ...cook, readings: [[0, 301]] })).status).toBe(422);
  expect((await request(`${endpoint}/${id}`, second, 'PUT', { ...cook, id: first })).status).toBe(422);
  expect(await (await request(oven, second)).json()).toEqual([]);
});

test('the 1,000-cook cap is per user across equipment', async () => {
  const users = [testCookId(2001), testCookId(2002)];
  const db = await storage('singleton');
  for (const user of users) {
    await db.exec(`
      WITH RECURSIVE seed(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seed WHERE n < 999),
        fixtures AS (SELECT printf('00000000-0000-4000-8000-%012d', n) AS id FROM seed)
      INSERT INTO cooks (user_id, id, equipment, started_at, cook)
      SELECT ?, id, 'oven:fan', ?, json_set(?, '$.id', id, '$.equipment', 'oven:fan') FROM fixtures
    `, user, cook.started_at, JSON.stringify(cook));
  }
  for (const user of users) {
    expect((await request(`${endpoint}/${id}`, user, 'PUT', cook)).status).toBe(204);
    expect((await request(`${endpoint}/${id}`, user, 'PUT', cook)).status).toBe(204);
    const extra = testCookId(1000);
    expect((await request(`${endpoint}/${extra}`, user, 'PUT', { ...cook, id: extra })).status).toBe(409);
  }
  expect(await db.exec('SELECT count(*) AS count FROM cooks WHERE user_id IN (?, ?) GROUP BY user_id', ...users))
    .toEqual([{ count: 1000 }, { count: 1000 }]);
});

test('concurrent first requests copy all legacy pages once, and deleted cooks stay deleted after eviction', async () => {
  const db = await storage('singleton');
  expect(await db.exec('SELECT user_id FROM migrated_users WHERE user_id = ?', legacyUser)).toEqual([]);
  const responses = await Promise.all([request(oven, legacyUser), request(oven, legacyUser)]);
  const latest = Array.from({ length: 10 }, (_, index) => ({ ...cook, id: testCookId(101 - index) }));
  for (const response of responses) {
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(latest);
  }
  expect(await db.exec('SELECT count(*) AS count FROM cooks WHERE user_id = ?', legacyUser)).toEqual([{ count: 101 }]);
  const marker = await db.exec('SELECT migrated_at FROM migrated_users WHERE user_id = ?', legacyUser);
  expect(marker).toEqual([{ migrated_at: expect.any(String) }]);

  expect((await request(oven, legacyUser, 'DELETE')).status).toBe(204);
  const legacy = await storage(`user:${legacyUser}`);
  expect(await legacy.exec('SELECT count(*) AS count FROM legacy_cooks')).toEqual([{ count: 101 }]);
  await legacy.exec('ALTER TABLE legacy_cooks RENAME TO unavailable_legacy_cooks');
  await runtime.unsafeEvictDurableObject('chefs', 'ChefsDO', { name: 'singleton' });
  expect(await (await request(oven, legacyUser)).json()).toEqual([]);
  expect(await db.exec('SELECT migrated_at FROM migrated_users WHERE user_id = ?', legacyUser)).toEqual(marker);
});

const forecast = '/api/chefs/roast/forecast';
test.each(parity.forecasts)('public forecast matches Python $name', async ({ payload, expected }) => {
  const response = await request(forecast, undefined, 'POST', payload);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toEqual(expected);
});

test('forecast validates the plan snapshot and limits request size', async () => {
  expect((await request(forecast)).status).toBe(405);
  const malformed = await runtime.dispatchFetch(new URL(forecast, 'https://chefs.test'), { method: 'POST', body: '{' });
  expect(malformed.status).toBe(422);
  expect(await malformed.json()).toEqual({ detail: 'Invalid forecast.' });
  const payload = parity.forecasts[0].payload;
  expect((await request(forecast, undefined, 'POST', { ...payload, curve: [[0, 5], [0, 6]] })).status).toBe(422);
  expect((await request(forecast, undefined, 'POST', { ...payload, readings: [[721, 5]] })).status).toBe(422);
  expect((await request(forecast, undefined, 'POST', 'a'.repeat(100001))).status).toBe(413);
});
