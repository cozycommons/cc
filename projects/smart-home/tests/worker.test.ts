import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const api = '/api/smart-home';
const migrationToken = 'test-migration-token';
const lamp = 'light.lamp';
const plug = 'switch.plug';
const rows = ['smart_home_profiles', 'smart_home_snapshots', 'smart_home_commands'] as const;
let contents: string;
let runtime: Miniflare;
let users = 0;

function start(token?: string) {
  return new Miniflare({
    cf: false, unsafeInspectDurableObjects: true, workers: [{ config: {
      name: 'smart-home', compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
      manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm', contents } } },
      env: {
        SMART_HOME: { type: 'durable-object', worker: 'smart-home', exportName: 'SmartHomeDO' },
        ...(token ? { MIGRATION_TOKEN: { type: 'text', value: token } } : {}),
      },
      exports: { SmartHomeDO: { type: 'durable-object', storage: 'sqlite' } },
    } }],
  });
}

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['src/worker.ts'], bundle: true, format: 'esm', write: false, external: ['cloudflare:workers', 'node:*'],
  });
  contents = bundle.outputFiles[0].text;
  runtime = start(migrationToken);
  await runtime.ready;
}, 30_000);
afterAll(async () => { await runtime?.dispose(); });

/** Each test gets its own accounts, so none depends on another's rows or rate limits. */
const account = () => `10000000-0000-4000-8000-${String(++users).padStart(12, '0')}`;
const database = () => runtime.unsafeGetDurableObjectStorage('smart-home', 'SmartHomeDO', { name: 'singleton' });

async function send(path: string, method = 'GET', headers: Record<string, string> = {}, body?: unknown) {
  const response = await runtime.dispatchFetch(new URL(path, 'https://home.test'), {
    method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: (text ? JSON.parse(text) : null) as any };
}
const as = (user: string, extra: Record<string, string> = {}) =>
  ({ 'X-Commons-App-User': user, 'X-Commons-App-Role': 'member', ...extra });
const mine = (user: string, path: string, method = 'GET', body?: unknown, extra?: Record<string, string>) =>
  send(api + path, method, as(user, extra), body);
const bridge = (token: string, path: string, body?: unknown) =>
  send(api + path, 'POST', { 'X-Cozy-Bridge-Token': token }, body);
const admin = (user: string, path: string, method = 'GET', body?: unknown) =>
  send(`/_admin/${path}`, method, { Authorization: `Bearer ${migrationToken}`, 'X-Migration-User': user }, body);

const device = (entity: string, control = 'on_off', more = {}) =>
  ({ entity_id: entity, hardware_status: 'simulated', attributes: { control }, ...more });
const snapshot = (more = {}) => ({ source_mode: 'simulated', summary: {}, devices: [device(lamp), device(plug, 'off')], ...more });
const command = (key: string, more = {}) => ({ entity_ids: [lamp], state: 'on', idempotency_key: key, ...more });

async function pair(more = {}) {
  const user = account();
  const { token } = (await mine(user, '/token/rotate', 'POST')).body;
  expect((await bridge(token, '/ingest', snapshot(more))).status).toBe(200);
  return { user, token: token as string };
}
const sync = async (token: string, results: unknown[] = [], mode = 'simulated') =>
  (await bridge(token, '/bridge/sync', { mode, results })).body.commands;

describe('access', () => {
  const routes = [
    ['/state', 'GET'], ['/profile', 'PUT'], ['/token/rotate', 'POST'], ['/token', 'POST'], ['/token', 'DELETE'],
    ['/home', 'GET'], ['/commands', 'GET'], ['/commands', 'POST'],
    ['/commands/2e4e2765-5a62-4191-a637-2ace357c50af', 'GET'], ['/commands/2e4e2765-5a62-4191-a637-2ace357c50af', 'DELETE'],
  ];

  test('reports health without requiring an account', async () => {
    const user = account();
    expect((await send('/health')).body).toEqual({ status: 'ok', app: 'smart-home' });
    expect((await send(`${api}/health`)).body).toEqual({ user: null, role: 'public' });
    expect((await mine(user, '/health')).body).toEqual({ user, role: 'member' });
  });

  test.each(routes)('%s %s fails closed', async (path, method) => {
    const user = account();
    const { token } = (await mine(user, '/token/rotate', 'POST')).body;
    const body = method === 'POST' || method === 'PUT' ? {} : undefined;
    for (const headers of [
      {}, as('not-a-uuid'), { 'X-Commons-App-User': user }, as(user, { 'X-Commons-App-Role': 'public' }),
      as(user, { 'X-Commons-App-Role': 'admin' }), { 'X-Cozy-Bridge-Token': token }, { Authorization: `Bearer ${token}` },
    ] as Record<string, string>[]) expect((await send(api + path, method, headers, body)).status).toBe(401);
    expect((await mine(user, path, method, body, { 'X-Commons-App-Test-Account': '1' })).status).toBe(403);
    const other = await mine(user, path, method, body, { 'X-Smart-Home-Account': account() });
    expect([other.status, other.body.code]).toEqual([409, 'account_changed']);
  });

  test('the Durable Object checks identity itself, and only the singleton answers', async () => {
    const namespace = await runtime.getDurableObjectNamespace('SMART_HOME');
    const ask = (name: string, headers = {}) =>
      namespace.get(namespace.idFromName(name)).fetch(`https://home.test${api}/state`, { headers });
    expect((await ask('singleton')).status).toBe(401);
    expect((await ask('singleton', as(account(), { 'X-Commons-App-Test-Account': '1' }))).status).toBe(403);
    expect((await ask('other', as(account()))).status).toBe(404);
  });

  test('unknown routes and methods are refused', async () => {
    const user = account();
    expect((await mine(user, '/nothing')).status).toBe(404);
    expect((await mine(user, '/commands/not-an-id')).status).toBe(404);
    expect((await send('/api/other', 'GET', as(user))).status).toBe(404);
    const wrong = await mine(user, '/state', 'DELETE');
    expect([wrong.status, wrong.headers.get('allow')]).toEqual([405, 'GET']);
  });

  test('agents read devices and queue commands but cannot touch keys or layout', async () => {
    const { user } = await pair();
    const agent = { 'X-Commons-App-Caller': 'mcp' };
    expect((await mine(user, '/home', 'GET', undefined, agent)).status).toBe(200);
    expect((await mine(user, '/commands', 'POST', command('a', { client_id: 'tester' }), agent)).status).toBe(201);
    expect((await mine(user, '/commands', 'POST', command('b', { client_id: 'spoofed' }))).status).toBe(201);
    const stored = (await admin(user, 'export')).body.tables.smart_home_commands;
    expect(stored.map((row: { client_id: string }) => row.client_id).sort()).toEqual(['tester', null].sort());
    for (const [path, method] of [['/state', 'GET'], ['/profile', 'PUT'], ['/token', 'DELETE'], ['/token/rotate', 'POST']]) {
      expect((await mine(user, path, method, method === 'PUT' ? {} : undefined, agent)).status).toBe(403);
    }
  });
});

describe('profile and state', () => {
  test('a new home gets the default layout, and the agent view does not create one', async () => {
    const user = account();
    expect((await mine(user, '/home')).body).toEqual({ home: null, snapshot: null });
    expect((await admin(user, 'export')).body.tables.smart_home_profiles).toEqual([]);
    const { body } = await mine(user, '/state');
    expect(body).toMatchObject({
      profile: { name: 'My Home', device_pins: {}, has_ingest_token: false, ingest_token_prefix: null },
      snapshot: null, room_summary: {},
    });
    expect(body.profile.layout.rooms).toHaveLength(5);
  });

  test('saves name, layout and merged pins, and pins override the bridge', async () => {
    const { user, token } = await pair();
    const room = { id: ' den ', name: 'Den', x: 5, y: 5.005, w: 50, h: 90 };
    await mine(user, '/profile', 'PUT', { device_pins: { [plug]: { x_pct: 1, y_pct: 2 }, constructor: { x_pct: 3, y_pct: 3 } } });
    const saved = await mine(user, '/profile', 'PUT', {
      name: '  My 1-Bed ', layout: { rooms: [room] }, device_pins: { [lamp]: { x_pct: 33.456, y_pct: 140 } },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.profile).toMatchObject({
      name: 'My 1-Bed', layout: { rooms: [{ id: 'den', name: 'Den', w: 50 }] },
      device_pins: { [plug]: { x_pct: 1, y_pct: 2 }, [lamp]: { x_pct: 33.46, y_pct: 100 } },
    });
    await bridge(token, '/ingest', snapshot());
    const devices = (await mine(user, '/state')).body.snapshot.devices;
    expect(devices[0]).toMatchObject({ entity_id: lamp, x_pct: 33.46, y_pct: 100 });
  });

  test.each([
    { extra: 1 }, { name: ' ' }, { name: 'x'.repeat(81) }, { layout: { rooms: [] } }, { layout: {} },
    { layout: { rooms: [{ id: 'a', name: 'A', x: 0, y: 0, w: 2, h: 50 }] } },
    { layout: { rooms: [1, 2].map(() => ({ id: 'a', name: 'A', x: 0, y: 0, w: 50, h: 50 })) } },
    { device_pins: { a: { x_pct: '1', y_pct: 1 } } }, { device_pins: { a: null } }, 'not json', [],
  ])('rejects profile %j and changes nothing', async (body) => {
    const user = account();
    const before = (await mine(user, '/state')).text;
    expect((await mine(user, '/profile', 'PUT', body)).status).toBe(422);
    expect((await mine(user, '/state')).text).toBe(before);
  });

  test('answers 304 until an ingest, a layout change or a key change', async () => {
    const { user, token } = await pair();
    const read = (etag?: string) => mine(user, '/state', 'GET', undefined, etag ? { 'If-None-Match': etag } : {});
    let etag = (await read()).headers.get('etag') ?? '';
    expect(etag).toMatch(/^W\/"[0-9a-f]{32}"$/);
    for (const change of [
      () => bridge(token, '/ingest', snapshot()),
      () => mine(user, '/profile', 'PUT', { name: 'Renamed' }),
      () => mine(user, '/token', 'DELETE'),
    ]) {
      const cached = await read(`"other", ${etag}`);
      expect([cached.status, cached.text, cached.headers.get('etag')]).toEqual([304, '', etag]);
      expect(cached.headers.get('cache-control')).toBe('private, no-store');
      await change();
      const fresh = await read(etag);
      expect(fresh.status).toBe(200);
      expect(fresh.headers.get('etag')).not.toBe(etag);
      etag = fresh.headers.get('etag') ?? '';
    }
  });

  test('summarizes rooms', async () => {
    const item = (room: string, category: string, state: string, attributes = {}, status = 'live') =>
      ({ entity_id: `x.${category}`, room, category, state, attributes, hardware_status: status });
    const { user } = await pair({ devices: [
      item('living_room', 'light', 'on'), item('living_room', 'plug', 'on', {}, 'simulated'),
      item('living_room', 'climate', 'heat', { temp_f: 70.44 }), item('living_room', 'climate', 'heat', { temp_f: 1 }),
      item('living_room', 'air_quality', 'good', { co2: 645 }), item('kitchen', 'leak', 'wet'), item('__proto__', 'leak', 'dry'),
    ] });
    const { room_summary: summary } = (await mine(user, '/state')).body;
    expect(summary.living_room).toEqual({ count: 5, live_count: 4, lights_on: 2, active_leaks: 0, temp_f: 70.4, co2_ppm: 645 });
    expect(summary.kitchen).toEqual({ count: 1, live_count: 1, lights_on: 0, active_leaks: 1 });
  });
});

describe('bridge', () => {
  test('stores only a hash, and rotating or revoking a key stops the old one at once', async () => {
    const { user, token } = await pair();
    expect(token).toMatch(/^cch_[\w-]{43}$/);
    const [stored] = (await admin(user, 'export')).body.tables.smart_home_profiles;
    expect(stored.ingest_token_hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(stored)).not.toContain(token);
    const next = (await mine(user, '/token/rotate', 'POST')).body;
    expect(next.token_prefix).toBe(next.token.slice(0, 12));
    for (const path of ['/ingest', '/bridge/sync']) expect((await bridge(token, path, {})).status).toBe(401);
    expect((await bridge(next.token, '/bridge/sync', { mode: 'live' })).status).toBe(200);
    expect((await mine(user, '/token', 'DELETE')).body).toEqual({ revoked: true });
    expect((await bridge(next.token, '/bridge/sync', { mode: 'live' })).status).toBe(401);
  });

  test('refuses missing and malformed keys, and never reads one from Authorization or a session', async () => {
    const { user, token } = await pair();
    for (const path of ['/ingest', '/bridge/sync']) {
      for (const headers of [
        {}, { Authorization: `Bearer ${token}` }, as(user), { 'X-Cozy-Bridge-Token': `Bearer ${token}` },
        { 'X-Cozy-Bridge-Token': `cch_${'q'.repeat(43)}` }, { 'X-Cozy-Bridge-Token': 'cch_short' },
        { 'X-Cozy-Bridge-Token': `${token}x` }, { 'X-Cozy-Bridge-Token': `cch_${'q'.repeat(200)}` },
      ] as Record<string, string>[]) expect((await send(api + path, 'POST', headers, snapshot())).status).toBe(401);
    }
    expect((await send(`${api}/ingest`, 'GET', { 'X-Cozy-Bridge-Token': token })).status).toBe(405);
  });

  test('a key replaced while its body is still arriving cannot write', async () => {
    const { user, token } = await pair();
    const before = (await admin(user, 'export')).body.tables.smart_home_snapshots;
    const bytes = new TextEncoder().encode(JSON.stringify(snapshot({ summary: { late: true } })));
    let finish = () => {};
    const revoked = new Promise<void>((resolve) => { finish = resolve; });
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(bytes.slice(0, 10));
        await revoked;
        controller.enqueue(bytes.slice(10));
        controller.close();
      },
    });
    const late = runtime.dispatchFetch(`https://home.test${api}/ingest`, {
      method: 'POST', headers: { 'X-Cozy-Bridge-Token': token }, body, duplex: 'half',
    } as unknown as Parameters<typeof runtime.dispatchFetch>[1]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await mine(user, '/token', 'DELETE');
    finish();
    expect((await late).status).toBe(401);
    expect((await admin(user, 'export')).body.tables.smart_home_snapshots).toEqual(before);
  });

  test('bounds bodies and rates per home', async () => {
    const { user, token } = await pair();
    expect((await bridge(token, '/bridge/sync', 'x'.repeat(8193))).status).toBe(413);
    expect((await bridge(token, '/ingest', 'x'.repeat(512 * 1024 + 1))).status).toBe(413);
    let last = await bridge(token, '/bridge/sync', { mode: 'live' });
    for (let sent = 2; sent < 61; sent += 1) last = await bridge(token, '/bridge/sync', { mode: 'live' });
    expect(last.status).toBe(429);
    expect(Number(last.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await bridge(token, '/ingest', snapshot())).status).toBe(200);
    expect((await bridge((await pair()).token, '/bridge/sync', { mode: 'live' })).status).toBe(200);
    expect((await mine(user, '/state')).status).toBe(200);
  });

  test('cleans telemetry and rejects bad payloads without replacing the last snapshot', async () => {
    const { user, token } = await pair({
      captured_at: '2026-12-24T03:00:00.123456-05:00',
      devices: [{ entity_id: lamp, name: `${'😀'.repeat(90)}`, state: 72, x_pct: -5, unexpected: 'dropped', attributes: [] }],
    });
    const kept = (await mine(user, '/state')).body.snapshot;
    expect(kept.captured_at).toBe('2026-12-24T08:00:00.123456Z');
    expect(kept.devices).toEqual([{
      entity_id: lamp, name: '😀'.repeat(80), room: 'living_room', category: 'sensor', state: '72',
      hardware_status: 'simulated', x_pct: 0, y_pct: 50, attributes: {},
    }]);
    for (const bad of [
      { source_mode: 'other' }, { summary: null }, { devices: {} }, { devices: [{}] }, { captured_at: 'yesterday' },
      { devices: Array(121).fill(device(lamp)) }, { history: Array(241).fill(1) }, { events: Array(101).fill(1) },
      { devices: [device(lamp, 'none', { x_pct: '1' })] }, { summary: { note: 'at\n192.168.88.12' } },
      { events: [{ '10.0.0.4': 1 }] },
    ]) expect((await bridge(token, '/ingest', snapshot(bad))).status, JSON.stringify(bad).slice(0, 80)).toBe(422);
    const nest = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;
    for (const depth of [1_100, 100_000]) {
      for (const body of [
        `{"summary":{"a":${nest(depth)}},"devices":[]}`,
        `{"summary":{},"devices":[],"history":${nest(depth)}}`,
        `{"summary":{},"devices":[{"entity_id":"${lamp}","attributes":{"a":${nest(depth)}}}]}`,
      ]) expect((await bridge(token, '/ingest', body)).status).toBe(422);
    }
    expect((await mine(user, '/state')).body.snapshot).toEqual(kept);
  });
});

describe('commands', () => {
  test('are claimed once, in their own mode, and report one result', async () => {
    const { user, token } = await pair();
    const { command: queued, replayed } = (await mine(user, '/commands', 'POST', command('a', { brightness_pct: 50 }))).body;
    expect([queued.status, queued.simulated, replayed]).toEqual(['pending', true, false]);
    expect(await sync(token, [], 'live')).toEqual([]);
    expect(await sync(token)).toEqual([{ id: queued.id, entity_ids: [lamp], state: 'on', brightness_pct: 50 }]);
    expect(await sync(token)).toEqual([]);
    const done = { id: queued.id, outcomes: { [lamp]: 'on', 'light.unasked': 'on' } };
    await sync(token, [done], 'live');
    expect((await mine(user, `/commands/${queued.id}`)).body.command.status).toBe('pending');
    await sync(token, [done]);
    await sync(token, [{ ...done, outcomes: { [lamp]: 'error' } }]);
    expect((await mine(user, `/commands/${queued.id}`)).body.command).toMatchObject({ status: 'done', results: { [lamp]: 'on' } });
    expect((await mine(user, '/commands')).body.commands).toHaveLength(1);
    const replay = await mine(user, '/commands', 'POST', command('a', { brightness_pct: 50 }));
    expect([replay.status, replay.body.replayed, replay.body.command.id]).toEqual([200, true, queued.id]);
    const conflict = await mine(user, '/commands', 'POST', command('a', { state: 'off' }));
    expect([conflict.status, conflict.body.detail]).toEqual([409, expect.stringContaining('conflict')]);
  });

  test('expire unclaimed, go unconfirmed after a silent claim, and age out', async () => {
    const { user, token } = await pair();
    const db = await database();
    const past = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString().replace('Z', '000Z');
    const add = async (key: string) => (await mine(user, '/commands', 'POST', command(key))).body.command.id;
    const status = async (id: string) => (await mine(user, `/commands/${id}`)).body.command.status;

    const expired = await add('expired');
    await db.exec('UPDATE smart_home_commands SET expires_at = ? WHERE id = ?', past(1), expired);
    expect(await status(expired)).toBe('expired');
    expect(await sync(token)).toEqual([]);

    const silent = await add('silent');
    expect(await sync(token)).toHaveLength(1);
    await db.exec('UPDATE smart_home_commands SET claimed_at = ? WHERE id = ?', past(16), silent);
    await sync(token, [{ id: silent, outcomes: { [lamp]: 'on' } }]);
    expect(await status(silent)).toBe('unconfirmed');

    await db.exec('UPDATE smart_home_commands SET created_at = ? WHERE id = ?', past(660), silent);
    expect((await mine(user, '/commands', 'POST', command('silent'))).body.detail).toContain('fresh');
    await db.exec('UPDATE smart_home_commands SET created_at = ? WHERE id = ?', past(31 * 86_400), silent);
    await add('new');
    expect((await mine(user, `/commands/${silent}`)).status).toBe(404);
  });

  test('can be cancelled only while queued, and the key stays used', async () => {
    const { user, token } = await pair();
    const { id } = (await mine(user, '/commands', 'POST', command('a'))).body.command;
    expect((await mine(user, `/commands/${id}`, 'DELETE')).body.command.status).toBe('expired');
    expect(await sync(token)).toEqual([]);
    expect((await mine(user, '/commands', 'POST', command('a'))).body).toMatchObject({ replayed: true, command: { id } });
    const next = (await mine(user, '/commands', 'POST', command('b'))).body.command;
    await sync(token);
    expect((await mine(user, `/commands/${next.id}`, 'DELETE')).status).toBe(409);
  });

  test('need a fresh snapshot and local permission', async () => {
    const setup = await mine(account(), '/commands', 'POST', command('a'));
    expect([setup.status, setup.body.detail]).toEqual([409, expect.stringContaining('bridge.py mock')]);
    const { user } = await pair({ devices: [
      device(lamp), device(plug, 'off'), device('light.locked', 'none'), device('light.twin'), device('light.twin'),
    ] });
    for (const [more, detail, code] of [
      [{ entity_ids: ['light.other'] }, 'not in your home', 'unknown_device'], [{ entity_ids: [plug] }, 'off only', 'off_only'],
      [{ entity_ids: ['light.locked'] }, 'read-only', 'read_only'],
      [{ entity_ids: ['light.twin'] }, 'Duplicate', 'ambiguous_device'],
    ] as const) {
      const refused = await mine(user, '/commands', 'POST', command(detail, more));
      expect([refused.status, refused.body.detail, refused.body.code]).toEqual([409, expect.stringContaining(detail), code]);
    }
    await (await database()).exec("UPDATE smart_home_snapshots SET received_at = '2026-01-01T00:00:00.000000Z' WHERE owner_user_id = ?", user);
    expect((await mine(user, '/commands', 'POST', command('late'))).body.detail).toContain('offline');
  });

  test('cap five pending and six a minute, while a replay is free', async () => {
    const { user } = await pair();
    const statuses = [];
    for (const key of ['1', '2', '3', '4', '5', '6', '7']) statuses.push(await mine(user, '/commands', 'POST', command(key)));
    expect(statuses.map(({ status }) => status)).toEqual([201, 201, 201, 201, 201, 409, 429]);
    expect(statuses[5].body.detail).toContain('pending');
    expect(Number(statuses[6].headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await mine(user, '/commands', 'POST', command('1'))).status).toBe(200);
  });

  test.each([
    { entity_ids: [] }, { entity_ids: [lamp, lamp] }, { entity_ids: ['light.1'] }, { entity_ids: ['lock.front'] },
    { entity_ids: ['light.a\n'] }, { entity_ids: [`light.${'a'.repeat(115)}`] }, { entity_ids: [null] }, { state: 'toggle' },
    { state: 'off', brightness_pct: 50 }, { brightness_pct: 0 }, { brightness_pct: 101 }, { brightness_pct: true },
    { brightness_pct: 1.5 }, { brightness_pct: '1' }, { entity_ids: [lamp, plug], brightness_pct: 5 },
    { idempotency_key: '' }, { idempotency_key: 'k'.repeat(201) }, { idempotency_key: 'a\0' }, { extra: 1 },
  ])('reject %j', async (more) => {
    expect((await mine(account(), '/commands', 'POST', command('a', more))).status).toBe(422);
  });

  test('reject malformed bridge reports', async () => {
    const { token } = await pair();
    const result = { id: '2e4e2765-5a62-4191-a637-2ace357c50af', outcomes: { [lamp]: 'on' } };
    for (const body of [
      {}, { mode: 'hybrid' }, { mode: 'live', extra: 1 }, { mode: 'live', results: Array(11).fill(result) },
      ...[{ id: 1 }, { id: 'bad' }, { outcomes: { [lamp]: 'ok' } }, { outcomes: { 'lock.a': 'on' } }, { extra: 1 },
        { outcomes: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`light.a${i}`, 'on'])) },
      ].map((more) => ({ mode: 'live', results: [{ ...result, ...more }] })),
    ]) expect((await bridge(token, '/bridge/sync', body)).status, JSON.stringify(body)).toBe(422);
  });
});

test('one account cannot read, change, command or export another account’s home', async () => {
  const [a, b] = [await pair({ summary: { owner: 'a' } }), await pair({ summary: { owner: 'b' }, devices: [device('light.b')] })];
  const queued = (await mine(a.user, '/commands', 'POST', command('shared-key'))).body.command;
  const before = await admin(a.user, 'export');

  expect((await mine(b.user, '/state')).body.snapshot.summary).toEqual({ owner: 'b' });
  expect((await mine(b.user, '/home')).body.snapshot.devices.map((item: { entity_id: string }) => item.entity_id)).toEqual(['light.b']);
  expect((await mine(b.user, '/commands')).body.commands).toEqual([]);
  expect((await mine(b.user, `/commands/${queued.id}`)).status).toBe(404);
  expect((await mine(b.user, `/commands/${queued.id}`, 'DELETE')).status).toBe(404);
  expect((await mine(b.user, '/commands', 'POST', command('x'))).body.detail).toContain('not in your home');
  // The same key is a separate request for each account.
  expect((await mine(b.user, '/commands', 'POST', command('shared-key', { entity_ids: ['light.b'] }))).status).toBe(201);
  expect((await sync(b.token)).map((item: { entity_ids: string[] }) => item.entity_ids)).toEqual([['light.b']]);
  await sync(b.token, [{ id: queued.id, outcomes: { [lamp]: 'on' } }]);
  await bridge(b.token, '/ingest', snapshot({ summary: { owner: 'b2' } }));
  await mine(b.user, '/profile', 'PUT', { name: 'B', device_pins: { [lamp]: { x_pct: 1, y_pct: 1 } } });
  await mine(b.user, '/token', 'DELETE');

  const other = (await admin(b.user, 'export')).body.tables;
  expect(other.smart_home_profiles.map((row: { owner_user_id: string }) => row.owner_user_id)).toEqual([b.user]);
  expect(JSON.stringify(other)).not.toContain(before.body.tables.smart_home_profiles[0].id);
  expect((await admin(a.user, 'export')).body).toEqual(before.body);
  expect(await sync(a.token)).toHaveLength(1);
});

describe('migration', () => {
  const load = (user: string, tables: unknown, more = {}) => admin(user, 'import', 'POST', { tables, ...more });
  const supabase = (user: string, hash: string) => {
    const home = crypto.randomUUID();
    return {
      smart_home_profiles: [{
        id: home, owner_user_id: user, name: 'Home', layout: {}, device_pins: { [lamp]: { x_pct: 1, y_pct: 2 } },
        ingest_token_hash: hash, ingest_token_prefix: 'cch_12345678',
        created_at: '2026-12-01T00:00:00+00:00', updated_at: '2026-12-02T03:04:05.123456+00:00',
      }],
      smart_home_snapshots: [{
        id: crypto.randomUUID(), home_id: home, source_mode: 'live', captured_at: '2026-12-02T00:00:00.1+00:00',
        summary: { note: 'é 😀' }, devices: [device(lamp, 'on_off', { legacy: true })], history: [{ t: 1 }], events: ['x'],
        received_at: '2026-12-02T00:00:01.000001+00:00',
      }],
      smart_home_commands: [{
        id: crypto.randomUUID(), home_id: home, idempotency_key: 'old', source_mode: 'live', entity_ids: [lamp],
        desired: 'on', brightness_pct: 10, client_id: 'c', state: 'done', outcomes: { [lamp]: 'on' },
        created_at: '2026-12-02T00:00:00+00:00', expires_at: '2026-12-02T00:00:30+00:00',
        claimed_at: '2026-12-02T00:00:02+00:00', finished_at: '2026-12-02T00:00:03+00:00',
      }],
    };
  };

  test('routes are hidden without the token and need a valid account', async () => {
    const user = account();
    const authorization = { Authorization: `Bearer ${migrationToken}` };
    for (const path of ['/_admin', '/_admin/export', '/_admin/import', '/_admin/other']) {
      for (const headers of [{}, as(user), { Authorization: 'Bearer wrong' }, { Authorization: migrationToken }] as Record<string, string>[]) {
        expect((await send(path, 'GET', { 'X-Migration-User': user, ...headers })).status).toBe(404);
      }
    }
    for (const id of ['', 'bad']) {
      expect((await send('/_admin/export', 'GET', { ...authorization, 'X-Migration-User': id })).status).toBe(400);
    }
    expect((await admin(user, 'other')).status).toBe(404);
    expect((await admin(user, 'import')).status).toBe(404);

    const closed = start();
    try {
      for (const token of ['', 'undefined', migrationToken]) {
        const response = await closed.dispatchFetch('https://home.test/_admin/export', {
          headers: { Authorization: `Bearer ${token}`, 'X-Migration-User': user },
        });
        expect(response.status).toBe(404);
      }
    } finally {
      await closed.dispose();
    }
  });

  test('imports Supabase rows without loss, repeats safely, and keeps the bridge key working', async () => {
    const user = account();
    await mine(user, '/state');
    const token = `cch_${'m'.repeat(43)}`;
    const tables = supabase(user, createHash('sha256').update(token).digest('hex'));
    expect((await load(user, tables)).body).toEqual({ ok: true, profiles: 1, snapshots: 1, commands: 1 });
    const exported = (await admin(user, 'export')).body;
    const utc = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
      key.endsWith('_at') && typeof value === 'string'
        ? value.replace('+00:00', '').replace(/^([^.]*)(?:\.(\d+))?$/, (_, whole, part = '') => `${whole}.${part.padEnd(6, '0')}Z`)
        : value]));
    for (const name of rows) expect(exported.tables[name]).toEqual(tables[name].map(utc));
    expect((await load(user, tables)).status).toBe(200);
    expect((await send('/_admin/import', 'POST', { Authorization: `Bearer ${migrationToken}`, 'X-Migration-User': user }, exported)).status).toBe(200);
    expect((await admin(user, 'export')).body).toEqual(exported);
    expect((await mine(user, '/state')).body.profile.layout.rooms).toHaveLength(5);
    expect((await bridge(token, '/ingest', snapshot())).status).toBe(200);

    const stale = await load(user, tables);
    expect([stale.status, stale.body.detail]).toEqual([409, expect.stringContaining('replace: true')]);
    expect((await load(user, tables, { replace: true })).status).toBe(200);
  });

  test('a command that moved on after the export cannot be put back', async () => {
    const run = async (change: (home: { user: string; token: string; id: string }) => Promise<unknown>) => {
      const { user, token } = await pair();
      const { id } = (await mine(user, '/commands', 'POST', command('a'))).body.command;
      const { tables } = (await admin(user, 'export')).body;
      await change({ user, token, id });
      const before = (await admin(user, 'export')).body;
      const refused = await load(user, tables);
      expect([refused.status, refused.body.code]).toEqual([409, 'data_conflict']);
      expect((await admin(user, 'export')).body).toEqual(before);
      expect(await sync(token)).toEqual([]);
      expect((await load(user, before.tables)).status).toBe(200);
      return (await mine(user, `/commands/${id}`)).body.command.status;
    };
    expect(await run(async ({ token }) => { expect(await sync(token)).toHaveLength(1); })).toBe('pending');
    for (const [reported, status] of [['on', 'done'], ['error', 'failed']]) {
      expect(await run(async ({ token, id }) => {
        await sync(token);
        await sync(token, [{ id, outcomes: { [lamp]: reported } }]);
      })).toBe(status);
    }
    expect(await run(async ({ user, id }) => {
      expect((await mine(user, `/commands/${id}`, 'DELETE')).status).toBe(200);
    })).toBe('expired');
  });

  test('a command with different content is refused, and one that moved on elsewhere is accepted', async () => {
    const { user, token } = await pair();
    await mine(user, '/commands', 'POST', command('a'));
    const { tables } = (await admin(user, 'export')).body;
    const [queued] = tables.smart_home_commands;
    const using = (more: object, options = {}) =>
      load(user, { ...tables, smart_home_commands: [{ ...queued, ...more }] }, options);
    for (const more of [
      { entity_ids: [plug] }, { desired: 'off' }, { brightness_pct: 5 }, { source_mode: 'live' }, { client_id: 'other' },
      { idempotency_key: 'b' }, { created_at: '2026-01-01T00:00:00Z' }, { expires_at: '2099-01-01T00:00:00Z' },
    ]) expect((await using(more)).status, JSON.stringify(more)).toBe(409);

    const finished = {
      state: 'failed', claimed_at: queued.created_at, finished_at: queued.created_at, outcomes: { [plug]: 'on', [lamp]: 'error' },
    };
    expect((await using(finished)).status).toBe(200);
    expect(await sync(token)).toEqual([]);
    expect((await using({ ...finished, outcomes: { [lamp]: 'error', [plug]: 'on' } })).status).toBe(200);
    expect((await using({ ...finished, outcomes: { [lamp]: 'on' } })).status).toBe(409);
    expect((await using({ ...finished, state: 'done' })).status).toBe(409);
    expect((await using({})).status).toBe(409);
    expect((await using({}, { replace: true })).status).toBe(200);
  });

  test('refuses another account’s rows, unknown columns and colliding keys without changing anything', async () => {
    const [user, other] = [account(), account()];
    const tables = supabase(user, 'a'.repeat(64));
    expect((await load(user, tables)).status).toBe(200);
    const before = (await admin(user, 'export')).body;

    expect((await load(other, tables)).status).toBe(422);
    const theirs = supabase(other, 'b'.repeat(64));
    for (const bad of [
      { ...theirs, smart_home_snapshots: tables.smart_home_snapshots },
      { ...theirs, smart_home_commands: tables.smart_home_commands },
      { ...theirs, smart_home_profiles: [] },
      { ...theirs, smart_home_profiles: [{ ...theirs.smart_home_profiles[0], new_column: 1 }] },
      { ...theirs, smart_home_profiles: [{ ...theirs.smart_home_profiles[0], updated_at: 'never' }] },
      { smart_home_profiles: theirs.smart_home_profiles },
    ]) expect((await load(other, bad)).status).toBe(422);
    for (const collision of [
      supabase(other, 'a'.repeat(64)),
      { ...theirs, smart_home_snapshots: [{ ...theirs.smart_home_snapshots[0], id: tables.smart_home_snapshots[0].id }] },
      { ...theirs, smart_home_commands: [{ ...theirs.smart_home_commands[0], id: tables.smart_home_commands[0].id }] },
    ]) expect((await load(other, collision, { replace: true })).status).toBe(409);
    expect(Object.values((await admin(other, 'export')).body.tables)).toEqual([[], [], []]);
    expect((await admin(user, 'export')).body).toEqual(before);
  });
});
