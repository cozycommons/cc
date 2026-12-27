import { build } from 'esbuild';
import parity from './roast-parity.json';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, test } from 'vitest';

const first = '5196cf24-ee3c-4d2e-818a-cc6c3a71732e';
const second = 'c9a1349d-269c-4395-8021-472e78fc82c4';
const id = '2e4e2765-5a62-4191-a637-2ace357c50af';
const endpoint = '/api/chefs/cooks';
const oven = `${endpoint}?equipment=oven:still`;
const cook = { id, equipment: 'oven:still', technique: 'roast', started_at: '2026-12-01T12:00:00.000Z', setup: { fan: false }, readings: [[0, 4], [10, 19], [25, 45]] };
let runtime: Miniflare;

beforeAll(async () => {
  const bundle = await build({ entryPoints: ['src/worker.ts'], bundle: true, format: 'esm', write: false, external: ['cloudflare:workers'] });
  runtime = new Miniflare({ cf: false, workers: [{ config: {
    name: 'chefs', compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm', contents: bundle.outputFiles[0].text } } },
    env: { CHEFS: { type: 'durable-object', worker: 'chefs', exportName: 'ChefsDO' } },
    exports: { ChefsDO: { type: 'durable-object', storage: 'sqlite' } },
  } }] });
  await runtime.ready;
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
});

test('saved cooks are private, idempotent and deletable per oven', async () => {
  expect((await request(`${endpoint}/${id}`, first, 'PUT', cook)).status).toBe(204);
  expect((await request(`${endpoint}/${id}`, first, 'PUT', { ...cook, readings: [] })).status).toBe(204);
  const own = await request(oven, first);
  expect(own.headers.get('cache-control')).toBe('private, no-store');
  expect(await own.json()).toEqual([cook]);
  expect(await (await request(oven, second)).json()).toEqual([]);
  expect((await request(oven, second, 'DELETE')).status).toBe(204);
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
