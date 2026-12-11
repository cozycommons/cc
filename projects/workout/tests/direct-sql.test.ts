import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';

const owner = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
let runtime: Miniflare;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['src/worker.ts'], bundle: true, format: 'esm', write: false,
    external: ['cloudflare:workers', 'node:*'],
  });
  runtime = new Miniflare({
    cf: false,
    workers: [{
      config: {
        name: 'workout', compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
        manifest: {
          mainModule: 'worker.js',
          modules: { 'worker.js': { type: 'esm', contents: bundle.outputFiles[0].text } },
        },
        env: { WORKOUT: { type: 'durable-object', worker: 'workout', exportName: 'WorkoutAppDO' } },
        exports: { WorkoutAppDO: { type: 'durable-object', storage: 'sqlite' } },
      },
    }],
  });
  await runtime.ready;
}, 15_000);

afterAll(async () => { await runtime?.dispose(); });

function request(path: string, user: string, data?: unknown, caller = 'mcp') {
  return runtime.dispatchFetch('https://workout.test/api/workout' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { 'X-Commons-App-User': user, ...(caller ? { 'X-Commons-App-Caller': caller } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
}

test('SQL is hidden without an MCP decision and requires a valid user ID', async () => {
  const browser = await request('/sql', owner, { sql: 'SELECT 1' }, '');
  expect(browser.status).toBe(404);
  expect(await browser.json()).toEqual({ detail: 'Not Found' });
  expect((await request('/sql', owner, { sql: 'SELECT 1' }, 'browser')).status).toBe(404);
  expect((await request('/sql', 'invalid', { sql: 'SELECT 1' })).status).toBe(401);
});

test('the SDK migration ledger is outside the SQL surface', async () => {
  const result = await request('/sql', owner, {
    sql: "SELECT name FROM sqlite_master WHERE name = '_cozy_migrations'",
  });
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ rows: [] });
});

test('read mode binds values and caps the result', async () => {
  const read = await request('/sql', owner, { sql: 'SELECT ? AS value, ? AS count, ? AS missing;', params: ['abc', 7, null] });
  expect(read.status).toBe(200);
  expect(await read.json()).toEqual({ mode: 'read', row_count: 1, truncated: false, rows: [{ value: 'abc', count: 7, missing: null }] });

  const withQuery = await request('/sql', owner, {
    sql: 'WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < 501) SELECT n FROM numbers',
  });
  expect(withQuery.status).toBe(200);
  expect(await withQuery.json()).toEqual({
    mode: 'read', row_count: 500, truncated: true, rows: Array.from({ length: 500 }, (_, i) => ({ n: i + 1 })),
  });
  for (const sql of ['PRAGMA table_info(workout_rows)', 'PRAGMA index_list(workout_rows)', 'PRAGMA table_list', 'EXPLAIN SELECT 1']) {
    expect((await request('/sql', owner, { sql })).status, sql).toBe(200);
  }
});

test.each([
  'DELETE FROM workout_rows', 'UPDATE workout_rows SET payload = NULL',
  'WITH names AS (SELECT 1) DELETE FROM workout_rows', 'SELECT 1; SELECT 2', 'SELECT 1;;',
])('rejects %s in read mode', async (sql) => {
  expect((await request('/sql', owner, { sql })).status).toBe(422);
});

test.each(['ATTACH DATABASE ?', 'DETACH DATABASE main', 'PRAGMA table_info(workout_rows)',
  'DROP TABLE workout_rows', 'DELETE FROM workout_rows; SELECT 1', ' '])(
  'rejects %s in write mode', async (sql) => {
    expect((await request('/sql', owner, { sql, mode: 'write' })).status).toBe(422);
  },
);

test('writes capture bookmarks, update cached history, roll back failures, and remain isolated by user', async () => {
  const select = async (user: string) => {
    const result = await request('/sql', user, { sql: 'SELECT payload FROM workout_rows' });
    expect(result.status).toBe(200);
    return result.json();
  };
  const selectable = async () => {
    const response = await request('/exercises/selectable', owner);
    expect(response.status).toBe(200);
    return response.json();
  };
  const initial = await selectable();
  expect(initial).toContainEqual(expect.objectContaining({ id: 'bench_barbell' }));
  const payload = JSON.stringify({
    user_id: 'personal-app', session_id: 'workout', session_date: '2026-12-08',
    finished_at: '2026-12-08T02:11:00', completed_sets: [{ exercise_id: 'bench_barbell', weight: 321, reps: 12 }],
  });
  const write = async (sql: string, params: (string | number | null)[] = []) => {
    const result = await request('/sql', owner, { sql, params, mode: 'write' });
    expect(result.status, await result.clone().text()).toBe(200);
    return z.object({ bookmark: z.string().min(1), rows_written: z.number(), rows_read: z.number(),
      rows: z.array(z.unknown()), mode: z.literal('write'), truncated: z.boolean() }).parse(await result.json());
  };
  const insert = await write('INSERT INTO workout_rows VALUES (?, ?, ?) RETURNING row_key', ['workout_sessions', 'key', payload]);
  expect(insert).toMatchObject({ mode: 'write', bookmark: expect.any(String), rows_written: expect.any(Number),
    rows_read: expect.any(Number), rows: [{ row_key: 'key' }], truncated: false });
  expect(insert.bookmark).not.toBe('');
  expect(insert.rows_written).toBeGreaterThan(0);
  expect(await selectable()).toContainEqual(expect.objectContaining({ id: 'bench_barbell', target_weight: 321 }));
  expect(await select(other)).toMatchObject({ rows: [], row_count: 0 });

  const failure = await request('/sql', owner, { mode: 'write',
    sql: 'INSERT INTO workout_rows VALUES (?, ?, ?), (?, ?, ?)',
    params: ['workout_sessions', 'new-key', payload, 'workout_sessions', 'key', payload] });
  expect(failure.status).toBe(422);
  expect(await select(owner)).toMatchObject({ rows: [{ payload }], row_count: 1 });

  const updated = payload.replace('321', '123');
  const update = await write('UPDATE workout_rows SET payload = ? WHERE row_key = ?', [updated, 'key']);
  expect(update.bookmark).not.toBe(insert.bookmark);
  expect(update.rows_written).toBeGreaterThan(0);
  expect(await selectable()).toContainEqual(expect.objectContaining({ id: 'bench_barbell', target_weight: 123 }));
  const deleted = await write('DELETE FROM workout_rows WHERE row_key = ?', ['key']);
  expect(deleted.rows_written).toBeGreaterThan(0);
  expect(await selectable()).toEqual(initial);
  expect(await select(owner)).toMatchObject({ row_count: 0 });
  expect(await select(other)).toMatchObject({ row_count: 0 });
  await write('CREATE TABLE IF NOT EXISTS scratch (value TEXT)');
  await write('CREATE INDEX IF NOT EXISTS scratch_value ON scratch(value)');
});

test('write results cap returned rows while committing and counting the whole statement', async () => {
  const write = await request('/sql', other, {
    sql: 'CREATE TABLE IF NOT EXISTS scratch (value INTEGER)', mode: 'write',
  });
  expect(write.status).toBe(200);
  const result = await request('/sql', other, {
    sql: `INSERT INTO scratch
      WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < 501)
      SELECT n FROM numbers RETURNING value`,
    mode: 'write',
  });
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    rows: Array.from({ length: 500 }, (_, i) => ({ value: i + 1 })),
    rows_written: 501, truncated: true,
  });
  const read = await request('/sql', other, { sql: 'SELECT count(*) AS total FROM scratch' });
  expect(await read.json()).toMatchObject({ rows: [{ total: 501 }] });
});

test.each([['member', 200], ['viewer', 403]])(
  '%s can read Workout and gets %i for writes',
  async (role, writeStatus) => {
    const roleHeaders = {
      'X-Commons-App-User': owner,
      'X-Commons-App-Role': role,
      'X-Commons-App-Caller': 'mcp',
      'Content-Type': 'application/json',
    };
    const readSql = await runtime.dispatchFetch('https://workout.test/api/workout/sql', {
      method: 'POST', headers: roleHeaders, body: JSON.stringify({ sql: 'SELECT 1 AS ok', mode: 'read' }),
    });
    expect(readSql.status).toBe(200);

    const writeSql = await runtime.dispatchFetch('https://workout.test/api/workout/sql', {
      method: 'POST', headers: roleHeaders, body: JSON.stringify({ sql: 'CREATE TABLE IF NOT EXISTS member_test (id INTEGER)', mode: 'write' }),
    });
    expect(writeSql.status).toBe(writeStatus);

    const calendarRead = await runtime.dispatchFetch('https://workout.test/api/workout/calendar/month', {
      method: 'POST', headers: roleHeaders, body: JSON.stringify({ year: 2026, month: 12 }),
    });
    expect(calendarRead.status).toBe(200);

    const logRun = await runtime.dispatchFetch('https://workout.test/api/workout/activity/run', {
      method: 'POST', headers: roleHeaders, body: JSON.stringify({ date: '2026-12-08', duration_minutes: 25, distance: 3, distance_unit: 'miles' }),
    });
    expect(logRun.status).toBe(writeStatus);
  },
);

test('direct SQL enforces a response byte budget and marks results truncated', async () => {
  const big = 'x'.repeat(60_000);
  const res = await request('/sql', owner, {
    sql: `WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM rows WHERE n < 10)
      SELECT n, ? AS blob FROM rows`,
    params: [big],
    mode: 'read',
  });
  expect(res.status).toBe(200);
  const data = z.object({ rows: z.array(z.unknown()), truncated: z.boolean(), row_count: z.number() }).parse(await res.json());
  expect(data.truncated).toBe(true);
  expect(data.row_count).toBeGreaterThan(0);
  expect(data.row_count).toBeLessThan(10);
});

test('updating a missing activity returns 404 and updating an existing activity preserves its id', async () => {
  const headers = { 'X-Commons-App-User': owner, 'Content-Type': 'application/json' };
  const missing = await runtime.dispatchFetch('https://workout.test/api/workout/activity/does-not-exist', {
    method: 'PATCH', headers,
    body: JSON.stringify({ activity_type: 'run', date: '2026-12-08', duration_minutes: 30, distance: 3, distance_unit: 'miles', note: '' }),
  });
  expect(missing.status).toBe(404);

  const created = await runtime.dispatchFetch('https://workout.test/api/workout/activity/run', {
    method: 'POST', headers,
    body: JSON.stringify({ date: '2026-12-08', duration_minutes: 30, distance: 3, distance_unit: 'miles', note: 'first' }),
  });
  expect(created.status).toBe(200);
  const createdBody = z.object({ id: z.string() }).parse(await created.json());

  const updated = await runtime.dispatchFetch(`https://workout.test/api/workout/activity/${createdBody.id}`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ activity_type: 'run', date: '2026-12-08', duration_minutes: 35, distance: 3.5, distance_unit: 'miles', note: 'edited' }),
  });
  expect(updated.status).toBe(200);
  const updatedBody = z.object({ id: z.string(), note: z.string() }).parse(await updated.json());
  expect(updatedBody.id).toBe(createdBody.id);
  expect(updatedBody.note).toBe('edited');
});
