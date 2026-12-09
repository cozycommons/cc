import { expect, test } from 'vitest';
import { WorkoutApp } from '../src/app';
import { harness } from './harness';

test('migrated API saves exercise metadata, settings, active progress and three activity types across app restarts', async () => {
  const app = harness();
  try {
    const call = (path: string, method = 'GET', body?: unknown) => app.request('/api/workout' + path, method, body);
    expect((await app.request('/health')).status).toBe(200);
    expect(await (await call('/exercises')).json()).toHaveLength(26);
    expect((await call('/exercises/ranked')).status).toBe(200);
    const created = await call('/exercises', 'POST', { name: 'Migration test movement', primary: ['Chest'] });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ id: 'migration-test-movement' });
    expect(await (await call('/exercises/migration-test-movement', 'PATCH', { notes: 'sqlite persisted', working_weight: 42 })).json())
      .toMatchObject({ user_notes: 'sqlite persisted', user_working_weight: 42 });
    expect((await call('/profile/settings', 'PUT', { working_time_per_set_seconds: 80 })).status).toBe(200);
    const active = { session_id: 'migration-test', session: { blocks: [] }, progress: { completedSets: [1] } };
    expect(await (await call('/session/active', 'PUT', active)).json()).toMatchObject(active);
    expect(await (await call('/session/active')).json()).toMatchObject(active);
    const date = '2026-11-07';
    expect((await call('/session/complete', 'POST', { session_id: active.session_id, date,
      started_at: date + 'T12:00:00', finished_at: date + 'T12:20:00', completed_sets: [],
    })).status).toBe(200);
    expect((await call('/activity/run', 'POST', { date, distance: 3, duration_minutes: 30 })).status).toBe(200);
    expect((await call('/activity/muay-thai', 'POST', { date, duration_minutes: 45 })).status).toBe(200);
    expect((await call('/calendar/month', 'POST', { year: 2026, month: 11 })).status).toBe(200);
    expect((await call('/calendar/weekly-summary', 'POST', { reference_date: date })).status).toBe(200);
    const restarted = new WorkoutApp(app.storage);
    const get = (path: string) => restarted.fetch(new Request('https://workout.test' + path));
    expect(await (await get('/workout/activity/log')).json()).toHaveLength(3);
    expect(await (await get('/workout/profile/settings')).json()).toMatchObject({ working_time_per_set_seconds: 80 });
    expect((await get('/_admin/export')).status).toBe(404);
    for (const path of ['/data/workout.sqlite3', '/backend/main.py', '/requirements.txt']) expect((await get(path)).status).toBe(404);
  } finally { app.close(); }
});

test('an invalid migration row rejects the entire batch and disabled migration hides both routes', async () => {
  const app = harness();
  try {
    const valid = { table_name: 'workout_profiles', row_key: 'one', payload: '{}' };
    const invalid = await app.request('/_admin/import', 'POST', [valid, { ...valid, payload: '[]' }]);
    expect(invalid.status).toBe(422);
    expect(await (await app.request('/_admin/export')).json()).toEqual([]);
    expect((await app.request('/_admin/import', 'POST', [valid], 'wrong')).status).toBe(404);
  } finally { app.close(); }
});

test('request validation preserves FastAPI errors for invalid exercise and activity fields', async () => {
  const app = harness();
  try {
    const result = await app.request('/workout/exercises', 'POST', { name: '', primary: [42], rep_range: [0, 2] });
    expect(result.status).toBe(422);
    expect(await result.json()).toEqual({ detail: [
      { type: 'string_too_short', loc: ['body', 'name'], msg: 'String should have at least 1 character', input: '', ctx: { min_length: 1 } },
      { type: 'string_type', loc: ['body', 'primary', 0], msg: 'Input should be a valid string', input: 42 },
      { type: 'value_error', loc: ['body', 'rep_range'], msg: 'Value error, rep_range must contain a positive minimum no greater than the maximum',
        input: [0, 2], ctx: { error: {} } },
    ] });
    const dates = await app.request('/workout/activity/log?limit=oops&start_date=2026-02-31');
    expect(dates.status).toBe(422);
    expect(await dates.json()).toEqual({ detail: [
      { type: 'int_parsing', loc: ['query', 'limit'], msg: 'Input should be a valid integer, unable to parse string as an integer', input: 'oops' },
      { type: 'date_from_datetime_parsing', loc: ['query', 'start_date'], input: '2026-02-31',
        msg: 'Input should be a valid date or datetime, day value is outside expected range', ctx: { error: 'day value is outside expected range' } },
    ] });
    const missingEnd = await app.request('/workout/activity/log?start_date=2026-02-01');
    expect(missingEnd.status).toBe(400);
    expect(await missingEnd.json()).toEqual({ detail: 'start_date and end_date must be provided together' });
  } finally { app.close(); }
});
