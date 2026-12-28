import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, test } from 'vitest';

const token = 'synthetic-chefs-migration-token';
const userOf = (sequence: number) => `10000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
const cookId = (sequence: number) => `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
const cookOf = (sequence: number, changes = {}) => ({
  id: cookId(sequence), equipment: 'oven:still', technique: 'roast', started_at: '2026-12-01T12:00:00.000Z',
  setup: { fan: false }, readings: [[0, 4], [10, 19], [25, 45]], ...changes,
});
const cooksOf = (count: number, from = 1) => Array.from({ length: count }, (_, index) => cookOf(from + index));
const oven = '/api/chefs/cooks?equipment=oven:still';
let runtime: Miniflare, unset: Miniflare, empty: Miniflare;

beforeAll(async () => {
  const bundle = await build({
    bundle: true, format: 'esm', write: false, external: ['cloudflare:workers', 'node:*'], entryPoints: ['src/worker.ts'],
  });
  const start = (secret?: string) => new Miniflare({
    cf: false, unsafeInspectDurableObjects: true, workers: [{ config: {
      name: 'chefs', compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
      manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm', contents: bundle.outputFiles[0].text } } },
      env: {
        CHEFS: { type: 'durable-object', worker: 'chefs', exportName: 'ChefsDO' },
        ...(secret === undefined ? {} : { MIGRATION_TOKEN: { type: 'text' as const, value: secret } }),
      },
      exports: { ChefsDO: { type: 'durable-object', storage: 'sqlite' } },
    } }],
  });
  runtime = start(token);
  unset = start();
  empty = start('');
  await Promise.all([runtime.ready, unset.ready, empty.ready]);
}, 15_000);
afterAll(async () => { await Promise.all([runtime?.dispose(), unset?.dispose(), empty?.dispose()]); });

const storage = (name: string) => runtime.unsafeGetDurableObjectStorage('chefs', 'ChefsDO', { name });
const admin = (path: string, user?: string, init: { method?: string; body?: string } = {}, authorization = `Bearer ${token}`, target = runtime) =>
  target.dispatchFetch(`https://chefs.test/_admin/${path}`, { ...init, headers: {
    ...(authorization ? { Authorization: authorization } : {}), ...(user ? { 'X-Migration-User': user } : {}),
  } });
const importCooks = (user: string, cooks: unknown[]) => admin('import', user, { method: 'POST', body: JSON.stringify({ cooks }) });
const result = (counts: object) => ({ imported: 0, skipped: 0, forgotten: 0, forgotten_ids: [], conflicts: [], ...counts });
/** Imports in batches as the script does, and returns the last answer. */
async function importAll(user: string, cooks: unknown[]) {
  let last: unknown;
  for (let from = 0; from < cooks.length; from += 50) {
    const response = await importCooks(user, cooks.slice(from, from + 50));
    expect(response.status).toBe(200);
    last = await response.json();
  }
  return last;
}
const exported = async (user: string) => (await admin('export', user)).json();
const app = (path: string, user: string, method = 'GET', payload?: unknown) => runtime.dispatchFetch(`https://chefs.test${path}`, {
  method, headers: { 'X-Commons-App-User': user, 'X-Commons-App-Role': 'member' },
  ...(payload ? { body: JSON.stringify(payload) } : {}),
});

test.each(['export', 'import'])('/_admin/%s is hidden without the exact migration token', async (path) => {
  const init = path === 'import' ? { method: 'POST', body: '{"cooks":[]}' } : {};
  for (const authorization of ['', token, `Bearer ${token}x`, 'Bearer ', 'Bearer undefined']) {
    expect((await admin(path, userOf(1), init, authorization)).status).toBe(404);
  }
  for (const authorization of ['', `Bearer ${token}`, 'Bearer ', 'Bearer undefined']) {
    for (const target of [unset, empty]) expect((await admin(path, userOf(1), init, authorization, target)).status).toBe(404);
  }
  // The token is checked before the header, so a stranger cannot learn that the route exists.
  expect((await admin(path, undefined, init, 'Bearer wrong')).status).toBe(404);
});

test('the Durable Object checks the token itself', async () => {
  const namespace = await runtime.getDurableObjectNamespace('CHEFS');
  const response = await namespace.get(namespace.idFromName('singleton')).fetch('https://chefs.test/_admin/export', {
    headers: { 'X-Migration-User': userOf(1), 'X-Commons-App-User': userOf(1) },
  });
  expect(response.status).toBe(404);
});

test('only the singleton object answers operators, even with the token', async () => {
  const namespace = await runtime.getDurableObjectNamespace('CHEFS');
  const headers = { Authorization: `Bearer ${token}`, 'X-Migration-User': userOf(1) };
  for (const name of [`user:${userOf(1)}`, 'other']) {
    const object = namespace.get(namespace.idFromName(name));
    for (const path of ['export', 'export?readonly=1']) {
      expect((await object.fetch(`https://chefs.test/_admin/${path}`, { headers })).status).toBe(404);
    }
    expect((await object.fetch('https://chefs.test/_admin/import', { method: 'POST', headers, body: '{"cooks":[]}' })).status).toBe(404);
  }
});

test('a valid token still needs a target user, a known path and the right method', async () => {
  const init = { method: 'POST', body: '{"cooks":[]}' };
  for (const user of [undefined, 'not-a-user', `${userOf(1)}0`]) {
    expect((await admin('export', user)).status).toBe(400);
    expect((await admin('import', user, init)).status).toBe(400);
  }
  expect((await admin('other', userOf(1))).status).toBe(404);
  expect((await admin('export', userOf(1), init)).status).toBe(405);
  expect((await admin('import', userOf(1))).status).toBe(405);
});

test('imports are idempotent, keep the stored copy and export in id order', async () => {
  const user = userOf(2);
  const offset = cookOf(1, { id: cookId(1).toUpperCase(), started_at: '2026-12-01T07:00:00-05:00' });
  const first = await importCooks(user, [cookOf(3), offset, cookOf(2)]);
  expect(first.headers.get('cache-control')).toBe('private, no-store');
  expect(await first.json()).toEqual(result({ imported: 3, total: 3 }));
  expect(await (await importCooks(user, [cookOf(2, { readings: [] }), cookOf(4), cookOf(4)])).json())
    .toEqual(result({ imported: 1, skipped: 2, conflicts: [cookId(2)], total: 4 }));
  expect(await exported(user)).toEqual({ version: 1, user_id: user, cooks: cooksOf(4) });
  expect(await exported(user.toUpperCase())).toEqual({ version: 1, user_id: user, cooks: cooksOf(4) });
  expect(await (await app(oven, user)).json()).toHaveLength(4);
});

test('an invalid cook rejects its whole batch', async () => {
  const user = userOf(3);
  const invalid = [
    cookOf(2, { readings: [[0, 301]] }), cookOf(2, { id: 'nope' }), cookOf(2, { started_at: 'yesterday' }),
    cookOf(2, { user_id: user }), cookOf(2, { setup: { note: 'é'.repeat(2000) } }), null,
    ...[[1441, 4], [-1, 4], [0, -21], [0], [0, 4, 5], ['0', 4], [0, null], null, { 0: 0, 1: 4, length: 2 }]
      .map((reading) => cookOf(2, { readings: [reading] })),
    cookOf(2, { readings: {} }), cookOf(2, { readings: Array(1441).fill([0, 4]) }),
  ];
  for (const cook of invalid) expect((await importCooks(user, [cookOf(1), cook])).status).toBe(422);
  for (const body of ['{', '[]', '{}', '{"cooks":{}}']) {
    expect((await admin('import', user, { method: 'POST', body })).status).toBe(422);
  }
  expect((await admin('import', user, { method: 'POST' })).status).toBe(422);
  expect((await admin('import', user, { method: 'POST', body: ' '.repeat(256 * 1024 + 1) })).status).toBe(413);
  expect(await exported(user)).toEqual({ version: 1, user_id: user, cooks: [] });
});

test('the 1,000-cook cap covers stored and imported cooks, and going over writes nothing', async () => {
  const user = userOf(4);
  expect((await importCooks(user, cooksOf(51))).status).toBe(422);
  expect(await importAll(user, cooksOf(999))).toEqual(result({ imported: 49, total: 999 }));
  const over = await importCooks(user, cooksOf(2, 1000));
  expect(over.status).toBe(409);
  expect(await over.json()).toEqual({ detail: 'This import would exceed 1000 saved cooks.' });
  expect((await exported(user) as { cooks: unknown[] }).cooks).toHaveLength(999);
  expect(await (await importCooks(user, [cookOf(1), cookOf(1000)])).json()).toEqual(result({ imported: 1, skipped: 1, total: 1000 }));
  expect(await importAll(user, cooksOf(1000))).toEqual(result({ skipped: 50, total: 1000 }));
  expect(await (await importCooks(userOf(5), [cookOf(1)])).json()).toEqual(result({ imported: 1, total: 1 }));
});

test('a batch of the longest cooks fits in one request', async () => {
  const readings = Array.from({ length: 1440 }, (_, minute) => [minute, 100.5]);
  const cooks = cooksOf(10).map((cook) => ({ ...cook, readings }));
  expect(await (await importCooks(userOf(11), cooks)).json()).toEqual(result({ imported: 10, total: 10 }));
  expect(await exported(userOf(11))).toEqual({ version: 1, user_id: userOf(11), cooks });
});

test('one user\'s import never touches another\'s cooks, even with the same ids', async () => {
  const [mine, theirs] = [userOf(6), userOf(7)];
  expect((await app(`/api/chefs/cooks/${cookId(1)}`, theirs, 'PUT', cookOf(1))).status).toBe(204);
  const changed = cookOf(1, { readings: [] });
  expect(await (await importCooks(mine, [changed, cookOf(2)])).json()).toEqual(result({ imported: 2, total: 2 }));
  expect(await exported(theirs)).toEqual({ version: 1, user_id: theirs, cooks: [cookOf(1)] });
  expect(await exported(mine)).toEqual({ version: 1, user_id: mine, cooks: [changed, cookOf(2)] });
});

async function seedLegacy(user: string, count: number) {
  const legacy = await storage(`user:${user}`);
  for (const cook of cooksOf(count)) {
    await legacy.exec('INSERT INTO legacy_cooks (id, equipment, started_at, cook) VALUES (?, ?, ?, ?)',
      cook.id, cook.equipment, cook.started_at, JSON.stringify(cook));
  }
  return legacy;
}

test('export and import first copy the user\'s old per-user object', async () => {
  const [reader, writer] = [userOf(8), userOf(9)];
  await Promise.all([seedLegacy(reader, 2), seedLegacy(writer, 2)]);
  expect(await exported(reader)).toEqual({ version: 1, user_id: reader, cooks: cooksOf(2) });
  expect(await (await importCooks(writer, [cookOf(2, { readings: [] }), cookOf(3)])).json())
    .toEqual(result({ imported: 1, skipped: 1, conflicts: [cookId(2)], total: 3 }));
  expect(await exported(writer)).toEqual({ version: 1, user_id: writer, cooks: cooksOf(3) });
  // The copy is recorded, so deleting afterwards is final.
  expect((await app(oven, writer, 'DELETE')).status).toBe(204);
  expect(await exported(writer)).toEqual({ version: 1, user_id: writer, cooks: [] });
});

test('nothing is imported or exported while the old per-user object is unreadable', async () => {
  const user = userOf(10);
  const legacy = await seedLegacy(user, 1);
  await legacy.exec('ALTER TABLE legacy_cooks RENAME TO unavailable');
  expect((await admin('export', user)).status).toBe(503);
  expect((await importCooks(user, [cookOf(2)])).status).toBe(503);
  await legacy.exec('ALTER TABLE unavailable RENAME TO legacy_cooks');
  expect(await (await importCooks(user, [cookOf(2)])).json()).toEqual(result({ imported: 1, total: 2 }));
});

test('a readonly export previews the per-user copy and leaves the singleton\'s SQLite untouched', async () => {
  const user = userOf(12);
  const legacy = await seedLegacy(user, 101);
  const db = await storage('singleton');
  const changed = cookOf(2, { readings: [] });
  await db.exec('INSERT INTO cooks (user_id, id, equipment, started_at, cook) VALUES (?, ?, ?, ?, ?)',
    user, changed.id, changed.equipment, changed.started_at, JSON.stringify(changed));
  const tables = ['cooks', 'migrated_users', 'forgotten', 'legacy_cooks'];
  const contents = () => Promise.all(tables.map((table) => db.exec(`SELECT * FROM ${table} ORDER BY 1, 2`)));
  const before = await contents();
  const preview = await admin('export?readonly=1', user);
  expect(preview.headers.get('cache-control')).toBe('private, no-store');
  expect(preview.headers.get('content-type')).toBe('application/json');
  const expected = { version: 1, user_id: user, cooks: cooksOf(101).with(1, changed) };
  expect(await preview.json()).toEqual(expected);
  expect(await contents()).toEqual(before);

  // The real export makes the copy and agrees. From then on the preview does not need the old object.
  expect(await exported(user)).toEqual(expected);
  await legacy.exec('ALTER TABLE legacy_cooks RENAME TO unavailable');
  expect(await (await admin('export?readonly=1', user)).json()).toEqual(expected);
});

test('forgotten cooks stay forgotten through imports from the script and from another device', async () => {
  const [user, neighbor] = [userOf(13), userOf(14)];
  const fan = cookOf(3, { equipment: 'oven:fan' });
  await importCooks(user, [cookOf(1), fan]);
  expect((await app(oven, user, 'DELETE')).status).toBe(204);
  const future = new Date(Date.now() + 60_000).toISOString();
  const later = cookOf(4, { started_at: future });
  expect(await (await importCooks(user, [cookOf(1), cookOf(2), fan, later])).json()).toEqual(result({
    imported: 1, skipped: 1, forgotten: 2, forgotten_ids: [cookId(1), cookId(2)], total: 2,
  }));
  expect(await (await importCooks(neighbor, [cookOf(1)])).json()).toEqual(result({ imported: 1, total: 1 }));

  const refused = await app(`/api/chefs/cooks/${cookId(1)}?source=legacy`, user, 'PUT', cookOf(1));
  expect(refused.status).toBe(200);
  expect(await refused.json()).toEqual({ forgotten: true });
  expect((await app(`/api/chefs/cooks/${cookId(5)}?source=legacy`, user, 'PUT', cookOf(5, { started_at: future }))).status).toBe(204);
  expect((await exported(user) as { cooks: { id: string }[] }).cooks.map((cook) => cook.id)).toEqual([cookId(3), cookId(4), cookId(5)]);
  // A cook saved in the new account is not an old copy, even if it started before the forget.
  expect((await app(`/api/chefs/cooks/${cookId(1)}`, user, 'PUT', cookOf(1))).status).toBe(204);
});

test('a second forget moves the time forward', async () => {
  const user = userOf(15);
  const db = await storage('singleton');
  await db.exec('INSERT INTO forgotten (user_id, equipment, forgotten_at) VALUES (?, ?, ?)', user, 'oven:still', '2020-01-01T00:00:00.000Z');
  expect(await (await importCooks(user, [cookOf(1)])).json()).toEqual(result({ imported: 1, total: 1 }));
  expect((await app(oven, user, 'DELETE')).status).toBe(204);
  expect(await (await importCooks(user, [cookOf(1)])).json()).toEqual(result({ forgotten: 1, forgotten_ids: [cookId(1)], total: 0 }));
});

test('a conflict is a different cook, not a different key order', async () => {
  const user = userOf(16);
  await importCooks(user, [cookOf(1, { setup: { fan: false, lb: 2.5 } })]);
  expect(await (await importCooks(user, [cookOf(1, { setup: { lb: 2.5, fan: false } })])).json())
    .toEqual(result({ skipped: 1, total: 1 }));
  expect(await (await importCooks(user, [cookOf(1, { setup: { lb: 3, fan: false } })])).json())
    .toEqual(result({ skipped: 1, conflicts: [cookId(1)], total: 1 }));
});
