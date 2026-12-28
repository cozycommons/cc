import { createHash } from 'node:crypto';
import type { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import parity from './parity.json' with { type: 'json' };
import { migrationToken, startMaple } from './runtime.ts';

const api = '/api/maple';
const ingestPath = `${api}/ingest/exp-runs`;
const entry = parity.cases[0].entry;
const entryId = parity.cases[0].run?.run_id;
let runtime: Miniflare;
let users = 0;

beforeAll(async () => { runtime = await startMaple(migrationToken); }, 30_000);
afterAll(async () => { await runtime?.dispose(); });

/** Each test gets its own people, so none depends on another's rows. */
const person = () => `10000000-0000-4000-8000-${String(++users).padStart(12, '0')}`;
const as = (user: string, extra: Record<string, string> = {}) => ({ 'X-Commons-App-User': user, 'X-Commons-App-Role': 'member', ...extra });
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

async function send(path: string, method = 'GET', headers: Record<string, string> = {}, body?: unknown, on = runtime) {
  const response = await on.dispatchFetch(new URL(path, 'https://maple.test'), {
    method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: (text ? JSON.parse(text) : null) as any };
}
const mine = (user: string, path: string, method = 'GET', body?: unknown, extra?: Record<string, string>) =>
  send(api + path, method, as(user, extra), body);
const ship = (token: string, runs: unknown) => send(ingestPath, 'POST', { 'X-Cozy-Bridge-Token': token }, { runs });
const admin = (user: string, path: string, method = 'GET', body?: unknown) =>
  send(`/_admin/${path}`, method, { Authorization: `Bearer ${migrationToken}`, 'X-Migration-User': user }, body);
async function connect(user = person(), label = 'laptop') {
  const { status, body } = await mine(user, '/tokens', 'POST', { label });
  expect(status).toBe(201);
  return { user, id: body.id as string, token: body.token as string };
}
const mapsOf = async (user: string, query = '') => (await mine(user, `/runs${query}`)).body.runs.map((run: { map: string }) => run.map);

describe('access', () => {
  test('health needs no account', async () => {
    const user = person();
    expect((await send('/health')).body).toEqual({ ok: true, app: 'maple' });
    expect((await send(`${api}/health`)).body).toEqual({ user: null, role: 'public' });
    expect((await send(`${api}/health`, 'GET', { 'X-Commons-App-User': user, 'X-Commons-App-Role': 'public' })).body)
      .toEqual({ user: null, role: 'public' });
    expect((await mine(user, '/health')).body).toEqual({ user, role: 'member' });
  });

  test.each([
    ['/runs', 'GET'], ['/summary', 'GET'], ['/me', 'GET'], ['/tokens', 'GET'], ['/tokens', 'POST'],
    ['/tokens/2e4e2765-5a62-4191-a637-2ace357c50af', 'DELETE'], ['/tokens/2e4e2765-5a62-4191-a637-2ace357c50af/rotate', 'POST'],
    ['/tokens/2e4e2765-5a62-4191-a637-2ace357c50af/revoke', 'POST'],
  ])('%s %s needs a verified person', async (path, method) => {
    const { user, token } = await connect();
    const body = method === 'POST' ? {} : undefined;
    for (const headers of [
      {}, as('not-a-uuid'), { 'X-Commons-App-User': user }, as(user, { 'X-Commons-App-Role': 'public' }),
      as(user, { 'X-Commons-App-Role': 'admin' }), { 'X-Cozy-Bridge-Token': token }, { Authorization: `Bearer ${token}` },
    ] as Record<string, string>[]) expect((await send(api + path, method, headers, body)).status).toBe(401);
    expect(await mine(user, path, method, body, { 'X-Maple-Account': person() })).toMatchObject({ status: 409, body: { code: 'account_changed' } });
  });

  test('the Durable Object checks callers itself, and only the singleton answers', async () => {
    const namespace = await runtime.getDurableObjectNamespace('MAPLE');
    const ask = (name: string, path: string, headers = {}) =>
      namespace.get(namespace.idFromName(name)).fetch(`https://maple.test${path}`, { headers });
    expect((await ask('singleton', `${api}/runs`)).status).toBe(401);
    expect((await ask('singleton', '/_admin/export')).status).toBe(404);
    expect((await ask('other', `${api}/runs`, as(person()))).status).toBe(404);
  });

  test('unknown routes and methods are refused', async () => {
    const { user, id } = await connect();
    for (const path of ['/nothing', '/runs/1', '/tokens/not-an-id/rotate', `/tokens/${id}/other`, `/tokens/${id}/rotate/x`, `/tokens/${id}/constructor`]) {
      expect((await mine(user, path, 'POST', {})).status).toBe(404);
    }
    expect((await send('/api/other', 'GET', as(user))).status).toBe(404);
    for (const [path, method, allow] of [['/runs', 'POST', 'GET'], ['/tokens', 'PUT', 'GET, POST'], [`/tokens/${id}`, 'GET', 'DELETE'], [`/tokens/${id}/rotate`, 'GET', 'POST']]) {
      const { status, headers } = await mine(user, path, method);
      expect([status, headers.get('allow')]).toEqual([405, allow]);
    }
  });
});

describe('ingest', () => {
  test('refuses a missing, malformed, unknown, misplaced or revoked token', async () => {
    const { user, id, token } = await connect();
    const attempts: Record<string, string>[] = [
      {}, { Authorization: `Bearer ${token}` }, as(user), { 'X-Cozy-Bridge-Token': `Bearer ${token}` }, { 'X-Cozy-Bridge-Token': 'ccm_short' },
      { 'X-Cozy-Bridge-Token': `ccm_${'q'.repeat(43)}` }, { 'X-Cozy-Bridge-Token': `${token}x` }, { 'X-Cozy-Bridge-Token': token.replace('ccm_', 'cce_') },
    ];
    for (const headers of attempts) expect((await send(ingestPath, 'POST', headers, { runs: [entry] })).status).toBe(401);
    expect((await send(ingestPath, 'GET', { 'X-Cozy-Bridge-Token': token })).status).toBe(405);
    expect((await ship(token, [entry])).status).toBe(200);
    expect((await mine(user, `/tokens/${id}/revoke`, 'POST')).status).toBe(200);
    expect((await ship(token, [entry])).status).toBe(401);
    expect(await mapsOf(user)).toEqual([entry.map]);
  });

  test('takes the shared API\'s fixtures with the same ids, errors, rates and map totals', async () => {
    const { user, id, token } = await connect();
    const cases = parity.cases.slice(-50);
    expect((await ship(token, cases.map((each) => each.entry))).body).toEqual({ account_id: id, accepted: cases.map((each) => each.run?.run_id), rejected: [] });
    expect((await mine(user, '/summary')).body).toEqual({ maps: parity.maps, truncated: false });
    for (const edge of [parity.cases.slice(0, 40), parity.cases.slice(40, -50)]) {
      const { body } = await ship(token, edge.map((each) => each.entry));
      expect(body.accepted).toEqual(edge.filter((each) => each.run).map((each) => each.run?.run_id));
      expect(body.rejected).toEqual(edge.flatMap((each, index) => each.error ? [{ index, error: each.error }] : []));
    }
  });

  test('a repeated line replaces its totals and is never stored twice', async () => {
    const { user, id, token } = await connect();
    expect((await ship(token, [entry])).body).toEqual({ account_id: id, accepted: [entryId], rejected: [] });
    expect((await ship(token, [entry, { ...entry, exp: 220000, seconds: 7200 }])).body.accepted).toEqual([entryId, entryId]);
    const { runs } = (await mine(user, '/runs')).body;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ run_id: entryId, exp: 220000, seconds: 7200, exp_per_hour: 110000, estimated: false });
    expect(Object.keys(runs[0]).sort()).toEqual(Object.keys(parity.cases[0].view ?? {}).sort());
  });

  test('bounds the batch, the body and the rate', async () => {
    const { token } = await connect();
    const headers = { 'X-Cozy-Bridge-Token': token };
    expect((await ship(token, Array(51).fill(entry))).status).toBe(422);
    for (const body of ['nope', '[]', '{"runs":{}}', 'null']) expect((await send(ingestPath, 'POST', headers, body)).status).toBe(422);
    expect((await send(ingestPath, 'POST', headers, `{"runs":[],"pad":"${'x'.repeat(256 * 1024)}"}`)).status).toBe(413);
    // Without a Content-Length the bytes are counted as they arrive.
    const chunk = new Uint8Array(64 * 1024).fill(32);
    let sent = 0;
    async function* body() { while (sent++ < 6) yield chunk; }
    const streamed = await runtime.dispatchFetch(`https://maple.test${ingestPath}`, { method: 'POST', headers, body: body(), duplex: 'half' });
    expect(streamed.status).toBe(413);
    await streamed.text();
    const answers = [];
    for (let times = 0; times < 60; times += 1) answers.push(await ship(token, []));
    expect(answers.at(-1)?.status).toBe(429);
    expect(Number(answers.at(-1)?.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});

describe('limits', () => {
  const storage = () => runtime.unsafeGetDurableObjectStorage('maple', 'MapleDO', { name: 'singleton' });
  const usage = async (user: string) => (await (await storage()).exec('SELECT * FROM maple_usage WHERE owner_user_id = ?', user))[0];
  const set = async (user: string, column: string, value: number | string) =>
    (await storage()).exec(`UPDATE maple_usage SET ${column} = ? WHERE owner_user_id = ?`, value, user);
  const named = (count: number, exp = 1) => Array.from({ length: count }, (_, n) => ({ ...entry, map: `Map ${n}`, exp }));

  test('a line sent again unchanged is accepted and not counted', async () => {
    const { user, token } = await connect();
    await ship(token, named(3));
    const first = (await mine(user, '/runs')).body.runs;
    expect(await usage(user)).toMatchObject({ stored_runs: 3, changed_runs: 3 });
    expect((await ship(token, named(3))).body.accepted).toHaveLength(3);
    expect((await mine(user, '/runs')).body.runs).toEqual(first);
    await ship(token, [...named(2), ...named(1, 2)]);
    expect(await usage(user)).toMatchObject({ stored_runs: 3, changed_runs: 4 });
  });

  test('a day has a budget for all of a person\'s tokens, and going over stores nothing', async () => {
    const { user, token } = await connect();
    const second = await connect(user);
    await ship(token, named(2));
    await set(user, 'changed_runs', 4999);
    const over = await ship(second.token, named(2));
    expect([over.status, over.body.code]).toEqual([429, 'daily_limit']);
    const wait = Number(over.headers.get('retry-after'));
    expect(wait > 0 && wait <= 86_400).toBe(true);
    expect(await mapsOf(user)).toHaveLength(2);
    expect(await usage(user)).toMatchObject({ stored_runs: 2, changed_runs: 4999 });
    expect((await ship(token, named(2))).status).toBe(200);
    expect((await ship(token, named(1, 2))).status).toBe(200);
    expect((await ship(token, named(1, 3))).status).toBe(429);
    await set(user, 'day', '2026-01-01');
    expect((await ship(token, named(1, 3))).status).toBe(200);
    expect(await usage(user)).toMatchObject({ changed_runs: 1, token_changes: 0 });
  });

  test('a full account still updates the lines it has', async () => {
    const { user, token } = await connect();
    await ship(token, named(1));
    await set(user, 'stored_runs', 20_000);
    const { body } = await ship(token, [{ ...entry, map: 'New' }, { map: 1 }, ...named(1, 2)]);
    expect(body.accepted).toHaveLength(1);
    expect(body.rejected).toEqual([{ index: 0, error: 'you have 20000 runs, the most allowed' }, { index: 1, error: 'date is required' }]);
    expect((await mine(user, '/runs')).body.runs).toMatchObject([{ map: 'Map 0', exp: 2 }]);
  });

  test('new tokens are limited, and stopping one never is', async () => {
    const { user, id } = await connect();
    await set(user, 'token_changes', 100);
    expect((await mine(user, '/tokens', 'POST', {})).status).toBe(429);
    expect((await mine(user, `/tokens/${id}/rotate`, 'POST')).status).toBe(429);
    const { body } = await mine(user, `/tokens/${id}/revoke`, 'POST');
    expect((await mine(user, `/tokens/${id}/revoke`, 'POST')).body).toEqual(body);
    expect((await mine(user, `/tokens/${id}`, 'DELETE')).status).toBe(200);
  });

  test('reads and writes stay bounded however much is stored', async () => {
    const load = await startMaple(undefined, 'tests/load-worker.ts');
    const ask = async (call: string, more = {}) =>
      (await load.dispatchFetch('https://maple.test', { method: 'POST', body: JSON.stringify({ call, ...more }) })).json() as Promise<any>;
    try {
      await ask('seed', { runs: 19_900, maps: 3000 });
      for (const [call, most, length] of [
        ['runs', 600, 200], ['accountRuns', 600, 200], ['rareRuns', 5001, 0], ['levelRuns', 5200, 25], ['export', 210, undefined],
      ] as const) {
        const { read, written, length: found } = await ask(call);
        expect({ call, bounded: read <= most, written, found }).toEqual({ call, bounded: true, written: 0, found: length });
      }
      for (const call of ['summary', 'accountSummary']) {
        const { read, truncated, length } = await ask(call);
        expect({ bounded: read <= 6000, truncated, length }).toEqual({ bounded: true, truncated: true, length: 200 });
      }
      expect(await ask('levelSummary')).toMatchObject({ truncated: false });
      // A run is written to the table and two indexes, and the day's usage once.
      for (const call of ['insert', 'update']) {
        expect(await ask(call)).toMatchObject({ written: 151, length: 50 });
        expect(await ask(call)).toMatchObject({ written: 0, length: 50 });
      }
      expect((await ask('delete')).read).toBeLessThan(1100);
    } finally {
      await load.dispose();
    }
  }, 30_000);
});

describe('reads', () => {
  test('one person never sees another\'s runs, totals or tokens', async () => {
    const [ours, theirs] = [await connect(), await connect()];
    await ship(ours.token, [entry]);
    expect((await mine(theirs.user, '/runs')).body.runs).toEqual([]);
    expect((await mine(theirs.user, '/summary')).body.maps).toEqual([]);
    for (const [path, method] of [['', 'DELETE'], ['/rotate', 'POST'], ['/revoke', 'POST']]) {
      expect((await mine(theirs.user, `/tokens/${ours.id}${path}`, method)).status).toBe(404);
    }
    // The other person's token does not open their data either.
    expect((await mine(theirs.user, '/runs', 'GET', undefined, { 'X-Cozy-Bridge-Token': ours.token })).status).toBe(401);
    expect(await mapsOf(ours.user)).toEqual([entry.map]);
  });

  test('a telemetry token beside the sign-in narrows the answer to its account', async () => {
    const first = await connect();
    const second = await connect(first.user, 'desktop');
    await ship(first.token, [entry]);
    await ship(second.token, [{ ...entry, map: 'Other' }]);
    expect((await mapsOf(first.user)).sort()).toEqual([entry.map, 'Other']);
    const narrow = { 'X-Cozy-Bridge-Token': second.token };
    expect((await mine(first.user, '/runs', 'GET', undefined, narrow)).body.runs).toHaveLength(1);
    expect((await mine(first.user, '/summary', 'GET', undefined, narrow)).body.maps).toMatchObject([{ map: 'Other', runs: 1 }]);
    expect((await mine(first.user, '/me', 'GET', undefined, narrow)).body).toEqual({ id: second.id, label: 'desktop' });
    expect((await mine(first.user, '/runs', 'GET', undefined, { 'X-Cozy-Bridge-Token': 'ccm_bad' })).status).toBe(401);
  });

  test('filters, orders and bounds the list', async () => {
    const { user, token } = await connect();
    await ship(token, ['01', '03', '02'].map((day) => ({ ...entry, date: `2026-11-${day}`, map: `Map ${day}`, level: Number(day) })));
    expect(await mapsOf(user)).toEqual(['Map 03', 'Map 02', 'Map 01']);
    expect(await mapsOf(user, '?limit=1')).toEqual(['Map 03']);
    expect(await mapsOf(user, '?map=Map%2002')).toEqual(['Map 02']);
    expect(await mapsOf(user, '?map=')).toHaveLength(3);
    expect(await mapsOf(user, '?level=1')).toEqual(['Map 01']);
    expect((await mine(user, '/summary?level=2')).body.maps).toMatchObject([{ map: 'Map 02', runs: 1 }]);
    for (const query of ['?limit=0', '?limit=201', '?limit=x', '?level=1.5', '?limit=']) expect((await mine(user, `/runs${query}`)).status).toBe(422);
  });
});

describe('tokens', () => {
  test('are shown once and stored as a hash', async () => {
    const { user, id, token } = await connect();
    expect(token).toMatch(/^ccm_[\w-]{43}$/);
    const { body } = await mine(user, '/tokens');
    expect(body.tokens).toEqual([{ id, label: 'laptop', token_prefix: token.slice(0, 12), created_at: expect.any(String), revoked_at: null }]);
    const [stored] = (await admin(user, 'export')).body.tables.maple_accounts;
    expect(stored.token_hash).toBe(hashOf(token));
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  test('replacing one keeps its history and stops the old token, even after a revoke', async () => {
    const { user, id, token } = await connect();
    await ship(token, [entry]);
    await mine(user, `/tokens/${id}/revoke`, 'POST');
    const { body } = await mine(user, `/tokens/${id}/rotate`, 'POST');
    expect(body).toMatchObject({ id, label: 'laptop' });
    expect((await ship(token, [entry])).status).toBe(401);
    expect((await ship(body.token, [entry])).body.accepted).toEqual([entryId]);
    expect((await mine(user, '/runs')).body.runs).toHaveLength(1);
  });

  test('a long history goes a batch at a time, and its token stops at once', async () => {
    const { user, id, token } = await connect();
    for (let batch = 0; batch < 6; batch += 1) {
      await ship(token, Array.from({ length: 50 }, (_, n) => ({ ...entry, map: `Map ${batch}-${n}` })));
    }
    expect((await mine(user, `/tokens/${id}`, 'DELETE')).body).toEqual({ deleted: null });
    expect((await ship(token, [entry])).status).toBe(401);
    expect((await admin(user, 'export')).body.tables.maple_exp_runs).toHaveLength(50);
    expect((await mine(user, `/tokens/${id}`, 'DELETE')).body).toEqual({ deleted: id });
    expect((await mine(user, `/tokens/${id}`, 'DELETE')).status).toBe(404);
  });

  test('deleting one deletes its runs', async () => {
    const { user, id, token } = await connect();
    await ship(token, [entry]);
    expect((await mine(user, `/tokens/${id}`, 'DELETE')).body).toEqual({ deleted: id });
    expect((await ship(token, [entry])).status).toBe(401);
    const { tables } = (await admin(user, 'export')).body;
    expect(tables).toEqual({ maple_accounts: [], maple_exp_runs: [] });
    const storage = await runtime.unsafeGetDurableObjectStorage('maple', 'MapleDO', { name: 'singleton' });
    expect(await storage.exec('SELECT count(*) AS n FROM maple_exp_runs WHERE account_id = ?', id)).toMatchObject([{ n: 0 }]);
  });

  test('labels are cleaned, the number is bounded, and agents cannot manage them', async () => {
    const user = person();
    for (const [label, saved] of [[undefined, 'maple'], ['  a  ', 'a'], ['x'.repeat(90), 'x'.repeat(80)]]) {
      expect((await mine(user, '/tokens', 'POST', { label })).body.label).toBe(saved);
    }
    expect((await mine(user, '/tokens', 'POST', { label: 3 })).status).toBe(422);
    expect((await mine(user, '/tokens', 'POST', { label: 'x' }, { 'X-Commons-App-Caller': 'mcp' })).status).toBe(403);
    expect((await mine(user, '/runs', 'GET', undefined, { 'X-Commons-App-Caller': 'mcp' })).status).toBe(200);
    for (let more = 0; more < 7; more += 1) await connect(user);
    expect(await mine(user, '/tokens', 'POST', {})).toMatchObject({ status: 409, body: { code: 'token_limit' } });
  });
});

describe('migration', () => {
  const token = `ccm_${'t'.repeat(43)}`;
  const accountRow = (id: string, secret: string, extra = {}) => ({
    id, label: 'warner', token_hash: hashOf(secret), token_prefix: secret.slice(0, 12), owner_user_id: null,
    created_at: '2026-10-01T10:00:00.123456+00:00', ...extra,
  });
  const runRow = (account: string, more = {}) => {
    const run = parity.cases[0].run;
    return { id: person(), user_id: account, producer: 'exp', received_at: '2026-11-24T10:00:00.654321+00:00', ...run, ...more };
  };
  const tables = (accounts: unknown[], runs: unknown[]) => ({ tables: { maple_accounts: accounts, maple_exp_runs: runs } });

  test('the routes do not exist without the right token, and need a person', async () => {
    const closed = await startMaple();
    try {
      for (const headers of [{}, { Authorization: 'Bearer ' }, { Authorization: 'Bearer undefined' }] as Record<string, string>[]) {
        expect((await send('/_admin/export', 'GET', headers, undefined, closed)).status).toBe(404);
      }
    } finally {
      await closed.dispose();
    }
    const right = { Authorization: `Bearer ${migrationToken}` };
    for (const headers of [{}, { Authorization: 'Bearer wrong' }, { Authorization: migrationToken }, as(person())] as Record<string, string>[]) {
      for (const path of ['/_admin/export', '/_admin/import', '/_admin']) expect((await send(path, 'GET', headers)).status).toBe(404);
    }
    for (const user of ['', 'nobody']) expect((await send('/_admin/export', 'GET', { ...right, 'X-Migration-User': user })).status).toBe(400);
    expect((await admin(person(), 'other')).status).toBe(404);
    expect((await admin(person(), 'import')).status).toBe(405);
    expect((await admin(person(), 'export', 'POST', {})).status).toBe(405);
  }, 20_000);

  test('moves an ownerless Postgres account with its token, and repeats safely', async () => {
    const [user, id] = [person(), person()];
    const rows = tables([accountRow(id, token)], [runRow(id)]);
    const dry = await admin(user, 'import?readonly=1', 'POST', rows);
    expect(dry.body).toEqual({ readonly: true, accounts: { imported: 1, kept: 0 }, runs: { imported: 1, kept: 0 } });
    expect((await admin(user, 'export')).body.tables).toEqual({ maple_accounts: [], maple_exp_runs: [] });

    expect((await admin(user, 'import', 'POST', rows)).body).toEqual({ ...dry.body, readonly: false });
    expect((await admin(user, 'import', 'POST', rows)).body).toEqual({ readonly: false, accounts: { imported: 0, kept: 1 }, runs: { imported: 0, kept: 1 } });
    const exported = (await admin(user, 'export?readonly=1')).body;
    const { id: _surrogate, ...run } = rows.tables.maple_exp_runs[0] as Record<string, unknown>;
    expect(exported).toEqual({
      readonly: true, version: 1, user_id: user, next: null,
      tables: {
        maple_accounts: [{ ...accountRow(id, token), owner_user_id: user, created_at: '2026-10-01T10:00:00.123Z', revoked_at: null }],
        maple_exp_runs: [{ ...run, received_at: '2026-11-24T10:00:00.654Z' }],
      },
    });
    // An export is itself a valid import.
    expect((await admin(user, 'import', 'POST', { tables: exported.tables })).status).toBe(200);

    // The old token works, and an import repeated later cannot undo what it sends.
    expect((await ship(token, [{ ...entry, exp: 220000 }])).body.accepted).toEqual([entryId]);
    expect((await admin(user, 'import', 'POST', rows)).body.runs).toEqual({ imported: 0, kept: 1 });
    expect((await mine(user, '/runs')).body.runs).toMatchObject([{ exp: 220000 }]);
    const newer = tables([], [runRow(id, { exp: 5, received_at: '2099-01-01T00:00:00+00:00' })]);
    expect((await admin(user, 'import', 'POST', newer)).body.runs).toEqual({ imported: 1, kept: 0 });
  });

  test('refuses rows that are malformed or someone else\'s, and then changes nothing', async () => {
    const [user, other, id] = [person(), person(), person()];
    const secret = `ccm_${'u'.repeat(43)}`;
    const good = accountRow(id, secret);
    for (const [status, accounts, runs] of [
      [422, [{ ...good, owner_user_id: other }], []], [422, [{ ...good, token_hash: secret }], []], [422, [{ ...good, extra: 1 }], []],
      [422, [{ ...good, created_at: 'yesterday' }], []], [422, ['row'], []], [422, Array(11).fill(good), []], [422, {}, []],
      [422, [good], [runRow(id, { exp: null })]], [422, [good], [runRow(id, { run_id: 'x' })]], [422, [good], [runRow(id, { extra: 1 })]],
      [422, [good], [runRow(id, { producer: 'fm' })]], [422, [good], [runRow(id, { log_date: '2026-13-01' })]],
      [422, [good], Array(51).fill(runRow(id))], [409, [good], [runRow(person())]],
    ] as [number, any, any][]) expect((await admin(user, 'import', 'POST', tables(accounts, runs))).status).toBe(status);
    for (const body of [[], {}, { tables: { other: [] } }]) expect((await admin(user, 'import', 'POST', body)).status).toBe(422);
    expect((await admin(user, 'export')).body.tables.maple_accounts).toEqual([]);

    expect((await admin(user, 'import', 'POST', tables([good], [runRow(id)]))).status).toBe(200);
    const stolen = [tables([good], []), tables([], [runRow(id)]), tables([accountRow(person(), secret)], [])];
    for (const body of stolen) expect((await admin(other, 'import', 'POST', body)).status).toBe(409);
    expect((await admin(other, 'export')).body.tables).toEqual({ maple_accounts: [], maple_exp_runs: [] });
  });

  test('a person keeps at most ten accounts and 20,000 runs, in a dry run too', async () => {
    const user = person();
    const rows = Array.from({ length: 6 }, () => accountRow(person(), `ccm_${String(++users).padStart(43, 'v')}`));
    expect((await admin(user, 'import', 'POST', tables(rows, []))).status).toBe(200);
    const more = Array.from({ length: 5 }, () => accountRow(person(), `ccm_${String(++users).padStart(43, 'v')}`));
    for (const path of ['import?readonly=1', 'import']) expect((await admin(user, path, 'POST', tables(more, []))).status).toBe(409);
    expect((await admin(user, 'export')).body.tables.maple_accounts).toHaveLength(6);
    expect((await admin(user, 'import', 'POST', tables(more.slice(1), [runRow(rows[0].id)]))).status).toBe(200);
    const storage = await runtime.unsafeGetDurableObjectStorage('maple', 'MapleDO', { name: 'singleton' });
    expect(await storage.exec('SELECT stored_runs, changed_runs FROM maple_usage WHERE owner_user_id = ?', user)).toMatchObject([{ stored_runs: 1, changed_runs: 0 }]);
    await storage.exec('UPDATE maple_usage SET stored_runs = 20000 WHERE owner_user_id = ?', user);
    for (const path of ['import?readonly=1', 'import']) {
      expect((await admin(user, path, 'POST', tables([], [runRow(rows[1].id)]))).status).toBe(409);
    }
  });

  test('a repeated import does not reopen a revoked account', async () => {
    const [user, id] = [person(), person()];
    const rows = tables([accountRow(id, `ccm_${'w'.repeat(43)}`)], []);
    await admin(user, 'import', 'POST', rows);
    await mine(user, `/tokens/${id}/revoke`, 'POST');
    await admin(user, 'import', 'POST', rows);
    expect((await admin(user, 'export')).body.tables.maple_accounts[0].revoked_at).toEqual(expect.any(String));
  });

  test('exports in pages that cover every run once', async () => {
    const { user, token: live } = await connect();
    const second = await connect(user);
    const days = (from: number, count: number) => Array.from({ length: count }, (_, day) => ({ ...entry, map: `Map ${from + day}` }));
    for (const [secret, from, count] of [[live, 0, 50], [live, 50, 50], [live, 100, 50], [live, 150, 50], [second.token, 0, 10]] as const) {
      expect((await ship(secret, days(from, count))).status).toBe(200);
    }
    const first = (await admin(user, 'export')).body;
    const last = (await admin(user, `export?after=${first.next}`)).body;
    expect([first.tables.maple_exp_runs.length, last.tables.maple_exp_runs.length, last.next]).toEqual([200, 10, null]);
    const keys = [...first.tables.maple_exp_runs, ...last.tables.maple_exp_runs].map((run) => `${run.user_id}:${run.run_id}`);
    expect(new Set(keys).size).toBe(210);
    expect((await admin(user, 'export?after=x')).status).toBe(400);
  });
});
