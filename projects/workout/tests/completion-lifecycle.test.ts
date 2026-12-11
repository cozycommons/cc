import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { harness } from './harness';

let app: ReturnType<typeof harness>;
beforeEach(() => { app = harness(); });
afterEach(() => { app.close(); });

const completed = {
  session_id: 'completion-test',
  completed_sets: [{ exercise_id: 'bench_barbell', set_number: 1, reps: 8, weight: 100 }],
  started_at: '2026-11-17T19:00:00-05:00', finished_at: '2026-11-17T19:30:00-05:00', date: '2026-11-17',
};
const submit = (body = completed) => app.request('/api/workout/session/complete', 'POST', body);
const read = async (path: string) => (await app.request('/api/workout' + path)).json();
const sessionCount = () => app.db.prepare("SELECT COUNT(*) AS n FROM workout_rows WHERE table_name='workout_sessions'").get()?.n;

test('completion replay retains the first activity, duration and completed sets', async () => {
  const first = await submit();
  expect(first.status).toBe(200);
  const retry = await submit({ ...completed, finished_at: '2026-11-17T22:00:00-05:00', completed_sets: [] });
  expect(await retry.json()).toEqual(await first.json());
  expect(await read('/activity/log')).toMatchObject([{ duration_minutes: 30, completed_sets: completed.completed_sets }]);
  expect(sessionCount()).toBe(1);
});

test.each([1, 2, 3])('concurrent retries share one persisted completion (%d)', async () => {
  const responses = await Promise.all(Array.from({ length: 4 }, () => submit()));
  expect(responses.map(r => r.status)).toEqual([200, 200, 200, 200]);
  const entries = await Promise.all(responses.map(r => r.json()));
  expect(entries).toEqual(Array(4).fill(entries[0]));
  expect(sessionCount()).toBe(1);
  expect(await read('/activity/log')).toHaveLength(1);
});

test('completing a session clears it and refuses late progress while allowing a new session', async () => {
  const put = (session_id: string) => app.request('/api/workout/session/active', 'PUT', { session_id, session: { id: session_id } });
  expect((await put(completed.session_id)).status).toBe(200);
  await submit();
  expect(await read('/session/active')).toBeNull();
  const late = await put(completed.session_id);
  expect(late.status).toBe(409);
  expect(await late.json()).toEqual({ detail: 'This workout has already been completed.' });
  expect(await read('/session/active')).toBeNull();
  expect((await put('new')).status).toBe(200);
});

test('activity write failure rolls back the completed session and preserves active progress', async () => {
  const active = { session_id: completed.session_id, session: {}, progress: { round: 1 } };
  await app.request('/api/workout/session/active', 'PUT', active);
  app.db.exec(`CREATE TRIGGER fail_activity BEFORE INSERT ON workout_rows WHEN NEW.table_name = 'workout_activity_log'
    BEGIN SELECT RAISE(ABORT, 'disk write failed'); END`);
  const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
  try { expect((await submit()).status).toBe(500); }
  finally { logger.mockRestore(); }
  expect(sessionCount()).toBe(0);
  expect(await read('/activity/log')).toEqual([]);
  expect(await read('/session/active')).toMatchObject(active);
});

test('deleting a run preserves the completed lift', async () => {
  await submit();
  const run = await (await app.request('/api/workout/activity/run', 'POST', { date: completed.date, distance: 1, duration_minutes: 10 })).json();
  expect(run).toMatchObject({ pace_display: '10:00 /miles' });
  if (typeof run !== 'object' || run === null || !('id' in run)) throw new Error('Missing id');
  expect((await app.request('/api/workout/activity/' + run.id, 'DELETE')).status).toBe(200);
  expect(await read('/activity/log')).toMatchObject([{ activity_type: 'lift' }]);
  expect(sessionCount()).toBe(1);
});
