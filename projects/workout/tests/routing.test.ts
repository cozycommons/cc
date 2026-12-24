import { afterEach, expect, test, vi } from 'vitest';
import { WorkoutApp } from '../src/app';
import { route } from '../src/routing';
import { harness } from './harness';

const first = '51b9ec82-a8a8-4ca8-8a4a-764fc437112b';
const second = 'c0ffee00-0000-4000-8000-000000000002';
const token = 'routing-test-token';

const databases = new Map<string, ReturnType<typeof harness>>();
const getByName = vi.fn((name: string) => {
  let db = databases.get(name);
  if (!db) {
    db = harness();
    databases.set(name, db);
  }
  return new WorkoutApp(db.storage, token);
});
const assets = vi.fn(() => Promise.resolve(new Response('asset')));

afterEach(() => {
  for (const db of databases.values()) db.close();
  databases.clear();
  vi.clearAllMocks();
});

function request(path: string, init?: RequestInit, migrationToken: string | null = token) {
  return route(new Request('https://workout.test' + path, init), {
    ASSETS: { fetch: assets },
    WORKOUT: { getByName },
    MIGRATION_TOKEN: migrationToken ?? undefined,
  });
}

test('routes both API prefixes to isolated user databases and normalizes UUID case', async () => {
  const active = { session_id: 'first-session', session: { blocks: [] }, progress: { completedSets: [1] } };
  const saved = await request('/api/workout/session/active', {
    method: 'PUT',
    headers: { 'X-Commons-App-User': first.toUpperCase() },
    body: JSON.stringify(active),
  });
  expect(saved.status).toBe(200);
  const read = (user: string) => request('/workout/session/active', { headers: { 'X-Commons-App-User': user } });
  expect(await (await read(first)).json()).toMatchObject(active);
  expect(await (await read(second)).json()).toBeNull();
  expect(getByName.mock.calls).toEqual([[`user:${first}`], [`user:${first}`], [`user:${second}`]]);
});

test.each([undefined, 'not-a-uuid', first + '0'])('rejects invalid workout identity %s before DO lookup', async user => {
  for (const path of ['/api/workout/profile', '/workout/profile']) {
    const response = await request(path, { headers: user ? { 'X-Commons-App-User': user } : {} });
    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ detail: 'Authentication required' });
  }
  expect(getByName).not.toHaveBeenCalled();
});

test('rejects a stale browser account before writing to the newly signed-in user', async () => {
  const response = await request('/workout/session/active', {
    method: 'PUT',
    headers: { 'X-Commons-App-User': second, 'X-Workout-Account': first },
  });
  expect(response.status).toBe(401);
  expect(getByName).not.toHaveBeenCalled();
});

test.each([['wrong', token], [token, null], [undefined, token]])(
  'hides migration routes with an invalid or disabled token',
  async (provided, configured) => {
    for (const [path, method] of [['/_admin/import', 'POST'], ['/_admin/export', 'GET']]) {
      const headers = new Headers({ 'X-Migration-User': first });
      if (provided) headers.set('Authorization', `Bearer ${provided}`);
      expect((await request(path, { method, headers }, configured)).status).toBe(404);
    }
    expect(getByName).not.toHaveBeenCalled();
  },
);

test('validates migration identities and isolates imported data by target UUID', async () => {
  function admin(path: string, user?: string, rows?: unknown[]) {
    const headers = new Headers({ Authorization: `Bearer ${token}`, 'X-Commons-App-User': second });
    if (user) headers.set('X-Migration-User', user);
    return request('/_admin/' + path, { headers, method: rows ? 'POST' : 'GET', body: rows && JSON.stringify(rows) });
  }

  expect((await admin('export')).status).toBe(400);
  expect((await admin('export', 'invalid')).status).toBe(400);
  expect(getByName).not.toHaveBeenCalled();

  const rows = [{ table_name: 'workout_profiles', row_key: 'import-test', payload: '{}' }];
  expect(await (await admin('import', first.toUpperCase(), rows)).json()).toMatchObject({ imported: 1 });
  expect(await (await admin('export', first)).json()).toEqual(rows);
  expect(await (await admin('export', second)).json()).toEqual([]);
});

test('answers health and serves static assets without looking up any DO', async () => {
  expect(await (await request('/health')).json()).toEqual({ status: 'ok' });
  expect(assets).not.toHaveBeenCalled();
  expect(await (await request('/')).text()).toBe('asset');
  expect(assets).toHaveBeenCalledOnce();
  expect(getByName).not.toHaveBeenCalled();
});

test('private bootstrap reports active session and settings for the authenticated viewer only', async () => {
  const anonymous = await request('/workout/bootstrap');
  expect(anonymous.status).toBe(401);
  expect(getByName).not.toHaveBeenCalled();

  const active = { session_id: 'bootstrap-session', session: { blocks: [] }, progress: { round: 2 } };
  const editor = { 'X-Commons-App-User': first };
  await request('/workout/session/active', { method: 'PUT', headers: editor, body: JSON.stringify(active) });
  await request('/workout/profile', {
    method: 'PUT',
    headers: editor,
    body: JSON.stringify({ disabled_exercise_ids: [], working_time_per_set_seconds: 120 }),
  });

  for (const prefix of ['/workout', '/api/workout']) {
    const headers = { 'X-Commons-App-User': first.toUpperCase(), 'X-Commons-App-Role': 'viewer' };
    const bootstrap = await request(prefix + '/bootstrap', { headers });
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.headers.get('Cache-Control')).toBe('no-store');
    expect(await bootstrap.json()).toEqual({
      status: 'ok', user_id: first,
      active: { ...active, updated_at: expect.any(String) },
      settings: await (await request(prefix + '/profile/settings', { headers })).json(),
    });
    const isolated = await request(prefix + '/bootstrap', { headers: { 'X-Commons-App-User': second } });
    expect(await isolated.json()).toMatchObject({
      status: 'ok', user_id: second, active: null, settings: { working_time_per_set_seconds: 90 },
    });
    const wrongMethod = await request(prefix + '/bootstrap', { method: 'POST', headers: editor });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('Allow')).toBe('GET');
    expect(await (await request(prefix + '/health', { headers })).json()).toEqual({ status: 'ok' });
  }
});
