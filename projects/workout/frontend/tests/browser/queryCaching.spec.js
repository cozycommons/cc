import { expect, test } from '@playwright/test';
import { MOCK_SESSION } from '../../src/workout/constants.js';
import { DEFAULT_WEEKLY_SET_TARGETS } from '../../src/workout/store.js';

const user = '00000000-0000-4000-8000-000000000001';
const settings = { working_time_per_set_seconds: 90, weekly_set_targets: DEFAULT_WEEKLY_SET_TARGETS };
const exercises = [
  { id: 'pullup', name: 'Pull-Up', pattern: 'Vertical Pull', equipment: 'Bodyweight', primary: ['Back'], target_sets: 3, target_reps: 8 },
  { id: 'pushdown', name: 'Tricep Pushdown', pattern: 'Isolation Push', equipment: 'Cable', primary: ['Triceps'], target_sets: 3, target_reps: 8 },
];

async function interceptWorkout(page, { legacy = false, active = null } = {}) {
  const calls = new Map();
  const ids = [];
  let releaseActiveWrite;
  let holdActiveWrite = false;
  let activeWriteStatus = 200;
  let completionStatus = 200;
  await page.route('**/fonts.googleapis.com/**', route => route.abort());
  await page.route('**/workout/**', async route => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    const method = request.method();
    const key = `${method} ${pathname}${pathname.endsWith('/ranked') ? search : ''}`;
    calls.set(key, (calls.get(key) || 0) + 1);

    let result;
    switch (pathname) {
      case '/workout/bootstrap':
        if (legacy) {
          await route.fulfill({ status: 404, json: { detail: 'Not Found' } });
          return;
        }
        result = { status: 'ok', user_id: user, active, settings };
        break;
      case '/workout/health': result = { status: 'ok', user_id: user }; break;
      case '/workout/session/active':
        result = method === 'PUT' ? { ...request.postDataJSON(), updated_at: new Date().toISOString().slice(0, -1) } : active;
        if (method === 'PUT' && holdActiveWrite && !releaseActiveWrite) {
          await new Promise(resolve => { releaseActiveWrite = resolve; });
        }
        if (method === 'PUT' && activeWriteStatus !== 200) {
          await route.fulfill({ status: activeWriteStatus, json: { detail: 'Already completed' } });
          return;
        }
        break;
      case '/workout/profile/settings': result = settings; break;
      case '/workout/exercises/ranked':
      case '/workout/exercises/selectable':
      case '/workout/exercises/detail': result = exercises; break;
      case '/workout/exercises/preferences':
        result = exercises.map(exercise => ({ exercise_id: exercise.id, is_enabled: true }));
        break;
      case '/workout/activity/log': result = []; break;
      case '/workout/calendar/month': result = { days: [] }; break;
      case '/workout/calendar/weekly-summary': result = { muscle_groups: [] }; break;
      case '/workout/session/complete': {
        if (completionStatus !== 200) {
          await route.fulfill({ status: completionStatus, json: { detail: 'Save unavailable' } });
          return;
        }
        const { session_id, date } = request.postDataJSON();
        ids.push(session_id);
        result = { id: 'completed-lift', session_id, date, activity_type: 'lift' };
        break;
      }
      default: result = {};
    }

    await route.fulfill({ json: result });
  });

  return {
    calls,
    count: (path, method = 'GET') => calls.get(`${method} /workout/${path}`) || 0,
    ids,
    setActiveWriteStatus: status => { activeWriteStatus = status; },
    setCompletionStatus: status => { completionStatus = status; },
    holdWrite: () => { holdActiveWrite = true; },
    releaseWrite: () => { holdActiveWrite = false; releaseActiveWrite?.(); },
  };
}

test.use({ timezoneId: 'America/Los_Angeles' });

test('production boot and repeat navigation reuse fresh workout queries', async ({ page }) => {
  const { calls, count } = await interceptWorkout(page);
  await page.goto('/');
  const start = page.getByRole('button', { name: 'Start workout', exact: true });
  await expect(start).toBeVisible();
  expect([...calls.keys()].sort()).toEqual([
    'GET /workout/bootstrap',
    'GET /workout/exercises/ranked?time_budget=medium',
    'GET /workout/exercises/selectable',
  ]);

  const savedSettings = await page.evaluate(account => JSON.parse(localStorage.getItem(`workout:${account}:workout_profile_settings`)), user);
  expect(savedSettings).toMatchObject({ workingTimePerSetSeconds: 90 });

  const short = page.getByRole('radio', { name: '30m' });
  await short.focus();
  await expect.poll(() => count('exercises/ranked?time_budget=low')).toBe(1);
  await short.click();
  await expect(start).toBeVisible();
  await page.getByRole('radio', { name: '45m' }).click();
  await expect(start).toBeVisible();
  expect(count('exercises/ranked?time_budget=medium')).toBe(1);
  expect(count('exercises/ranked?time_budget=low')).toBe(1);
  expect(count('exercises/selectable')).toBe(1);

  const session = page.getByRole('button', { name: 'Session', exact: true });
  const library = page.getByRole('button', { name: 'Library', exact: true });
  const calendar = page.getByRole('button', { name: 'Calendar', exact: true });
  for (let visit = 0; visit < 2; visit++) {
    await library.click();
    await expect(page.getByRole('heading', { name: 'Pull-Up', exact: true })).toBeVisible();
    await expect(page.getByText('Loading exercise library…')).toHaveCount(0);
    await expect(page.getByRole('spinbutton')).toHaveCount(0);
    await calendar.click();
    await expect(page.getByText('Rest day — no activity logged.')).toBeVisible();
    await expect(page.getByText('Loading calendar…')).toHaveCount(0);
    await session.click();
    await expect(start).toBeVisible();
  }
  expect(count('exercises/detail')).toBe(1);
  expect(count('exercises/preferences')).toBe(1);
  expect(count('activity/log')).toBe(1);
  expect(count('calendar/weekly-summary', 'POST')).toBe(1);
  expect(count('exercises/ranked?time_budget=medium')).toBe(1);
  expect(count('exercises/selectable')).toBe(1);
});

test('older servers fall back to health and fetch active session and unchanged settings once', async ({ page }) => {
  const { count } = await interceptWorkout(page, { legacy: true });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Start workout' })).toBeVisible();
  expect(count('bootstrap')).toBe(1);
  expect(count('health')).toBe(1);
  expect(count('session/active')).toBe(1);
  expect(count('profile/settings')).toBe(1);
  expect(count('exercises/ranked?time_budget=medium')).toBe(1);
  expect(count('exercises/selectable')).toBe(1);
});

const currentSessionKey = `workout:${user}:currentSession`;
const readLocalSession = page => page.evaluate(key => JSON.parse(localStorage.getItem(key)), currentSessionKey);

async function seedLocalSession(page, fields = {}) {
  await page.addInitScript(({ key, session }) => {
    localStorage.setItem(key, JSON.stringify(session));
  }, { key: currentSessionKey, session: { ...MOCK_SESSION, ...fields } });
}

test('an unsynced local workout resumes and syncs when bootstrap returns no active workout', async ({ page }) => {
  const { count } = await interceptWorkout(page);
  await seedLocalSession(page);

  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Review workout completion' })).toBeVisible();
  expect(count('bootstrap')).toBe(1);
  expect(count('session/active')).toBe(0);
  expect(count('profile/settings')).toBe(0);
  expect(count('exercises/ranked?time_budget=medium')).toBe(0);
  await expect.poll(() => count('session/active', 'PUT')).toBe(1);
  await expect.poll(async () => (await readLocalSession(page))?.localDirty).toBe(false);
  expect(await readLocalSession(page)).toMatchObject({
    hasRemoteSync: true, lastSyncedUpdatedAt: expect.stringMatching(/Z$/),
  });
});

test('a clean previously synced workout stays cleared when bootstrap returns no active workout', async ({ page }) => {
  const { count } = await interceptWorkout(page);
  await seedLocalSession(page, { hasRemoteSync: true, localDirty: false });

  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Start workout', exact: true })).toBeVisible();
  expect(await readLocalSession(page)).toBeNull();
  expect(count('session/active', 'PUT')).toBe(0);
});

test('a 409 exits the obsolete local workout and refreshes the workout history', async ({ page }) => {
  const backend = await interceptWorkout(page);
  backend.holdWrite();
  backend.setActiveWriteStatus(409);
  await seedLocalSession(page, { hasRemoteSync: true, localDirty: true });

  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Review workout completion' })).toBeVisible();
  await expect.poll(() => backend.count('session/active', 'PUT')).toBe(1);
  await page.getByRole('button', { name: 'Calendar', exact: true }).click();
  await expect.poll(() => backend.count('activity/log')).toBe(1);
  backend.releaseWrite();
  await expect.poll(() => backend.count('activity/log')).toBe(2);
  await page.getByRole('button', { name: 'Session', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Start workout', exact: true })).toBeVisible();
  expect(await readLocalSession(page)).toBeNull();
  expect(backend.count('session/active', 'PUT')).toBe(1);
});

for (const { name, local, expectedTitle, sync } of [
  { name: 'dirty local edits win against a later server timestamp', local: { localDirty: true, updatedAt: '2026-03-08T03:00:00Z' }, expectedTitle: 'Local workout', sync: true },
  { name: 'newer clean progress wins by comparing timestamps in UTC', local: { localDirty: false, updatedAt: '2026-03-08T04:30:00Z' }, expectedTitle: 'Local workout', sync: true },
  { name: 'newer server progress replaces a clean local snapshot', local: { localDirty: false, updatedAt: '2026-03-08T03:00:00Z' }, expectedTitle: 'Remote workout', sync: false },
]) {
  test(name, async ({ page }) => {
    const backend = await interceptWorkout(page, {
      active: { session_id: MOCK_SESSION.id, session: { ...MOCK_SESSION, title: 'Remote workout' }, progress: {}, updated_at: '2026-03-08 04:00:00' },
    });
    if (sync) backend.holdWrite();
    await seedLocalSession(page, { ...local, hasRemoteSync: true, title: 'Local workout' });
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Review workout completion' })).toBeVisible();
    expect(await readLocalSession(page)).toMatchObject({ title: expectedTitle, localDirty: sync });
    if (sync) {
      await expect.poll(() => backend.count('session/active', 'PUT')).toBe(1);
      backend.releaseWrite();
    } else {
      expect(await readLocalSession(page)).toMatchObject({ lastSyncedUpdatedAt: '2026-03-08T04:00:00.000Z' });
    }
  });
}

test('add-exercise reuses the builder cache and completion waits for the sole active PUT', async ({ page }) => {
  const backend = await interceptWorkout(page);
  backend.holdWrite();
  await page.goto('/');
  await page.getByRole('button', { name: 'Start workout' }).click();
  const add = page.getByRole('button', { name: 'Add exercise', exact: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    await add.click();
    await expect(page.getByRole('button', { name: 'Add Pull-Up', exact: true })).toBeVisible();
    await expect(page.getByText('Loading exercise library…')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
  }
  expect(backend.count('exercises/selectable')).toBe(1);
  await expect.poll(() => backend.count('session/active', 'PUT')).toBe(1);
  await page.getByRole('button', { name: 'Review workout completion' }).click();
  await page.getByRole('button', { name: 'Save & finish', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Done.', exact: true })).toBeVisible();
  expect(backend.count('session/complete', 'POST')).toBe(0);
  backend.releaseWrite();
  await expect.poll(() => backend.count('session/complete', 'POST')).toBe(1);
  expect(backend.count('session/active', 'DELETE')).toBe(0);
  expect(backend.count('session/active', 'PUT')).toBe(1);
  const completedId = backend.ids[0];

  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('button', { name: 'Start workout' }).click();
  await page.getByRole('button', { name: 'Review workout completion' }).click();
  await page.getByRole('button', { name: 'Save & finish', exact: true }).click();
  await expect.poll(() => backend.ids.length).toBe(2);
  expect(backend.ids[1]).not.toBe(completedId);
  expect(backend.count('session/active', 'DELETE')).toBe(0);
});

test('favorite is optimistic and rolls back while the exercise defaults draft survives collapse', async ({ page }) => {
  await interceptWorkout(page);
  let rejectFavorite;
  await page.route('**/workout/exercises/pullup', async route => {
    await new Promise(resolve => { rejectFavorite = resolve; });
    await route.fulfill({ status: 503, json: { detail: 'Favorite unavailable' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  const favorite = page.getByRole('button', { name: 'Favorite Pull-Up' });
  await expect(favorite).toHaveAttribute('aria-pressed', 'false');
  await favorite.click();
  await expect(favorite).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => typeof rejectFavorite).toBe('function');
  rejectFavorite();
  await expect(page.getByText(/Favorite unavailable/)).toBeVisible();
  await expect(favorite).toHaveAttribute('aria-pressed', 'false');

  const expand = page.getByRole('button', { name: 'Edit defaults for Pull-Up' });
  const sets = page.getByRole('spinbutton', { name: 'Sets', exact: true });
  await expand.click();
  await expect(sets).toHaveValue('3');
  await sets.fill('6');
  await expand.click();
  await expect(sets).toHaveCount(0);
  await expand.click();
  await expect(sets).toHaveValue('6');
});

test('the workout display clock pauses behind another tab and resumes from elapsed time', async ({ page }) => {
  await interceptWorkout(page);
  await page.clock.install();
  await page.goto('/');
  await page.getByRole('button', { name: 'Start workout' }).click();
  const clock = page.getByText(/^Total \d+:\d+ \/ /);
  await expect(clock).toBeVisible();
  const initial = await clock.textContent();
  await page.clock.runFor(2000);
  await expect(clock).not.toHaveText(initial);

  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await expect(clock).toBeHidden();
  const hidden = await clock.textContent();
  await page.clock.runFor(3000);
  await expect(clock).toHaveText(hidden, { useInnerText: false });
  await page.getByRole('button', { name: 'Session', exact: true }).click();
  await expect(clock).toBeVisible();
  await expect(clock).not.toHaveText(hidden);
});


for (const method of ['GET', 'PUT']) {
  test(`an expired account signs out on a ${method} failure and clears cached private data`, async ({ page }) => {
    await interceptWorkout(page);
    if (method === 'GET') {
      await page.route('**/workout/exercises/detail', route => route.fulfill({
        status: 302, headers: { location: 'https://login.example.test/sign-in' },
      }));
    } else {
      await page.route('**/workout/profile/settings', route => route.fulfill({ status: 401, json: {} }));
    }
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Start workout', exact: true })).toBeVisible();
    const cacheKey = `workout:${user}:queries:v1`;
    await expect.poll(() => page.evaluate(key => Boolean(sessionStorage.getItem(key)), cacheKey)).toBe(true);
    if (method === 'GET') {
      await page.getByRole('button', { name: 'Library', exact: true }).click();
    } else {
      await page.getByRole('button', { name: 'Profile', exact: true }).click();
      await page.getByRole('button', { name: 'Save settings' }).click();
    }
    await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible();
    expect(await page.evaluate(key => sessionStorage.getItem(key), cacheKey)).toBeNull();
    await expect(page.getByRole('heading', { name: 'Workout settings' })).toHaveCount(0);
  });
}

test('a viewer can stay signed in after a read-only 403', async ({ page }) => {
  await interceptWorkout(page);
  await page.route('**/workout/profile/settings', route => route.fulfill({ status: 403, json: { detail: 'Read only' } }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Profile', exact: true }).click();
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Saved locally. Cloud sync pending.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Workout settings' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in with Google' })).toHaveCount(0);
});

test('a completion survives storage quota and network errors until remote retry succeeds', async ({ page }) => {
  const backend = await interceptWorkout(page);
  backend.setCompletionStatus(503);
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && /:(workout_sessions|sessions:)/.test(key)) {
        throw new DOMException('Storage quota reached', 'QuotaExceededError');
      }
      return setItem.call(this, key, value);
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Start workout' }).click();
  await expect.poll(async () => (await readLocalSession(page))?.id).toBeTruthy();
  const id = (await readLocalSession(page)).id;
  await page.getByRole('button', { name: 'Review workout completion' }).click();
  await page.getByRole('button', { name: 'Save & finish', exact: true }).click();
  await expect(page.getByText('Could not save your workout.', { exact: false })).toBeVisible();
  await expect(page.getByText('Saved on this device', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Done', exact: true })).toBeDisabled();
  expect((await readLocalSession(page))?.id).toBe(id);
  backend.setCompletionStatus(200);
  await page.getByRole('button', { name: 'Retry save' }).click();
  await expect(page.getByRole('button', { name: 'Done', exact: true })).toBeEnabled();
  expect(await readLocalSession(page)).toBeNull();
  expect(backend.ids).toEqual([id]);
});

test('a mounted ranked query reloads at Eastern midnight and on max age expiry', async ({ page }) => {
  const beforeMidnight = new Date('2026-03-08T04:59:50.000Z');
  await page.clock.install({ time: beforeMidnight });
  await interceptWorkout(page);
  let request = 0;
  await page.route('**/workout/exercises/ranked?*', route => {
    request++;
    return request === 3 ? route.fulfill({ status: 503, json: { detail: 'Unavailable' } })
      : route.fulfill({ json: [{ ...exercises[0], name: `Ranked exercise ${request}` }] });
  });
  await page.goto('/');
  await expect(page.getByText('Ranked exercise 1', { exact: true })).toBeVisible();
  await page.clock.runFor(11_000);
  await expect(page.getByText('Ranked exercise 2', { exact: true })).toBeVisible();
  await page.clock.fastForward(10 * 60_000);
  await expect(page.getByText('Could not load exercises.', { exact: false })).toBeVisible();
  expect(request).toBe(3);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText('Ranked exercise 4', { exact: true })).toBeVisible();
});


test('an earlier progress acknowledgement leaves more recent local edits dirty', async ({ page }) => {
  await interceptWorkout(page);
  const writes = [];
  await page.route('**/workout/exercises/selectable', route => route.fulfill({
    json: [...exercises, { ...exercises[0], id: 'squat', name: 'Front Squat' }],
  }));
  await page.route('**/workout/session/active', route => {
    return new Promise(resolve => {
      writes.push(async () => {
        await route.fulfill({ json: { ...route.request().postDataJSON(), updated_at: '2026-03-08 04:00:00' } });
        resolve();
      });
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Start workout', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  const initial = await readLocalSession(page);
  await page.getByRole('button', { name: 'Add exercise', exact: true }).click();
  await page.getByRole('button', { name: 'Add Front Squat', exact: true }).click();
  await expect.poll(async () => (await readLocalSession(page)).updatedAt).not.toBe(initial.updatedAt);
  await writes[0]();
  await expect.poll(() => writes.length).toBe(2);
  expect(await readLocalSession(page)).toMatchObject({ localDirty: true, lastSyncedUpdatedAt: null });
  await writes[1]();
  await expect.poll(async () => (await readLocalSession(page)).lastSyncedUpdatedAt).toBe('2026-03-08T04:00:00.000Z');
  expect(await readLocalSession(page)).toMatchObject({ localDirty: false, hasRemoteSync: true });
});

test('the calendar keeps day markers when a loaded month loses its marker cache entry', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-06-15T12:00:00Z') });
  await interceptWorkout(page);
  await page.route('**/workout/activity/log?*', route => route.fulfill({
    json: [{ id: 'run', date: '2026-06-15', activity_type: 'run', duration_minutes: 25 }],
  }));
  await page.goto('/tests/browser/harness.html?app&calendarCache');
  await page.getByRole('button', { name: 'Calendar', exact: true }).click();
  const day = page.getByRole('button', { name: /June 15.*Run/ });
  await expect(day).toBeVisible();
  expect(await page.evaluate(() => window.evictCalendarMarkers('calendarMonth:2026-06'))).toEqual({ before: true, after: false });
  await expect(day).toBeVisible();
});

test('builder swaps follow refreshed rankings and drop ineligible swaps and custom picks', async ({ page }) => {
  await interceptWorkout(page);
  const original = { ...exercises[0], substitute_group_id: 'back' };
  const alternative = { ...original, id: 'row', name: 'Cable Row' };
  let selectable = [original, alternative, exercises[1]];
  let ranked = [original, exercises[1]];
  await page.route('**/workout/exercises/selectable', route => route.fulfill({ json: selectable }));
  await page.route('**/workout/exercises/ranked?*', route => route.fulfill({ json: ranked }));
  const refresh = () => page.evaluate(accountId => {
    const channel = new BroadcastChannel('workout-cache-sync');
    channel.postMessage({ accountId, scope: 'queries', keys: ['selectableExercises', 'rankedExercises:*'] });
    channel.close();
  }, user);

  await page.goto('/');
  await page.getByRole('button', { name: 'Swap Pull-Up' }).click();
  await expect(page.getByText('Cable Row', { exact: true })).toBeVisible();
  ranked = [original, { ...exercises[1], name: 'Updated Tricep Pushdown' }];
  await refresh();
  await expect(page.getByText('Updated Tricep Pushdown', { exact: true })).toBeVisible();
  await expect(page.getByText('Cable Row', { exact: true })).toBeVisible();

  await page.getByRole('radio', { name: 'Custom' }).click();
  await page.getByRole('searchbox').fill('Cable Row');
  await page.getByRole('button', { name: /Cable Row/ }).click();
  await expect(page.getByRole('button', { name: 'Remove Cable Row' })).toBeVisible();
  selectable = [original, exercises[1]];
  await refresh();
  await expect(page.getByRole('button', { name: 'Remove Cable Row' })).toHaveCount(0);
  await page.getByRole('radio', { name: '45m' }).click();
  await expect(page.getByText('Pull-Up', { exact: true })).toBeVisible();
  await expect(page.getByText('Cable Row', { exact: true })).toHaveCount(0);
});


test('explicit discard clears local state and sends a keepalive DELETE before a pending PUT settles', async ({ page }) => {
  const backend = await interceptWorkout(page);
  backend.holdWrite();
  await page.addInitScript(() => {
    const fetch = window.fetch;
    window.fetch = (path, options) => {
      if (options?.method === 'DELETE') window.discardKeepalive = options.keepalive;
      return fetch(path, options);
    };
  });
  await page.goto('/');
  const start = page.getByRole('button', { name: 'Start workout', exact: true });
  await start.click();
  await expect.poll(() => backend.count('session/active', 'PUT')).toBe(1);
  await page.getByRole('button', { name: 'Review workout completion' }).click();
  await page.getByRole('button', { name: 'Discard workout' }).click();
  await page.getByRole('button', { name: 'Tap again to confirm discard' }).click();
  await expect(start).toBeVisible();
  expect(await readLocalSession(page)).toBeNull();
  expect(await page.evaluate(() => window.discardKeepalive)).toBe(true);
  await expect.poll(() => backend.count('session/active', 'DELETE')).toBe(1);
  backend.releaseWrite();
});
