import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, subscribeAuthFailure } from '../api.js';
import { getWorkoutAccount, setWorkoutAccount } from './account.js';
import {
  createExercise, deleteActivity, getWeeklySummary, listActivityLog, logLift, logMuayThai, logRun,
  saveSession, updateActivity, updateExerciseMetadata, updateExercisePreference, updateWorkoutProfileSettings,
} from './api.js';
import {
  accountEpoch, broadcastInvalidation, clearAccount, invalidate, isAccountEpoch, load, patch, peek, prime, subscribeKey, subscribeRevalidate,
} from './queryCache.js';
import { createActiveSessionWriter } from './sessionPersistence.js';
import { normalizeBackendExercise } from './libraryAdapter.js';

function deferred() {
  let resolve;
  const promise = new Promise(settle => { resolve = settle; });
  return { promise, resolve };
}

function mockStorage(t) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const storage = new Map();
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: key => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'sessionStorage', descriptor);
    else delete globalThis.sessionStorage;
  });
  return storage;
}

test('loads deduplicate across forced and ordinary readers and release failed requests', async t => {
  mockStorage(t);
  const account = 'dedupe';
  const gate = deferred();
  const fetcher = t.mock.fn(() => gate.promise);
  const first = load(account, 'selectableExercises', fetcher);
  const second = load(account, 'selectableExercises', fetcher, { forceRefresh: true });
  assert.equal(first, second);
  gate.resolve([]);
  assert.deepEqual(await first, []);
  assert.equal(fetcher.mock.callCount(), 1);
  assert.equal(peek(account, 'selectableExercises').hasData, true);

  const error = new Error('Temporary error');
  await assert.rejects(load(account, 'selectableExercises', async () => { throw error; }, { forceRefresh: true }), error);
  assert.deepEqual(peek(account, 'selectableExercises').data, []);
  assert.equal(await load(account, 'selectableExercises', async () => null, { forceRefresh: true }), null);
  assert.equal(peek(account, 'selectableExercises').hasData, true);
});

test('fresh, stale and expired snapshots keep null distinct from a missing query', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const account = 'freshness';
  const query = 'custom';
  const fetcher = t.mock.fn(async () => null);
  await load(account, query, fetcher, { freshMs: 100, maxAgeMs: 200 });
  assert.deepEqual(peek(account, query), { data: null, updatedAt: 1000, stale: false, fresh: true, hasData: true });
  await load(account, query, fetcher);
  assert.equal(fetcher.mock.callCount(), 1);
  t.mock.timers.tick(100);
  assert.deepEqual(peek(account, query), { data: null, updatedAt: 1000, stale: true, fresh: false, hasData: true });
  await assert.rejects(load(account, query, async () => { throw new Error('Offline'); }), /Offline/);
  assert.equal(peek(account, query).data, null);
  t.mock.timers.tick(100);
  assert.equal(peek(account, query).hasData, false);
  assert.equal(peek(account, query).data, undefined);
});

test('a speculative fetch can be cancelled unless a foreground reader joined it', async () => {
  const account = 'intent';
  const fetcher = async ({ signal }) => {
    signal?.throwIfAborted();
    return { days: [] };
  };
  const cancel = new AbortController();
  const prefetch = load(account, 'calendarMonth:2026-04', fetcher, { signal: cancel.signal, isBackground: true });
  cancel.abort();
  await assert.rejects(prefetch, { name: 'AbortError' });
  assert.equal(peek(account, 'calendarMonth:2026-04').hasData, false);

  const share = new AbortController();
  const speculative = load(account, 'calendarMonth:2026-04', fetcher, { signal: share.signal, isBackground: true });
  const foreground = load(account, 'calendarMonth:2026-04', fetcher);
  assert.equal(speculative, foreground);
  share.abort();
  assert.deepEqual(await foreground, { days: [] });
});

test('patches and invalidations fence stale GETs and notify only matching subscribers', async () => {
  const account = 'generations';
  const query = 'calendarMonth:2026-04';
  const late = deferred();
  prime(account, query, { value: 'old' });
  const received = [];
  const unsubscribe = subscribeKey(account, query, () => received.push(peek(account, query).data));
  const pending = load(account, query, () => late.promise, { forceRefresh: true });
  patch(account, query, value => ({ ...value, value: 'mutation' }));
  invalidate(account, 'weeklySummary:2026-04-05');
  late.resolve({ value: 'earlier GET' });
  await pending;
  assert.deepEqual(peek(account, query).data, { value: 'mutation' });
  assert.deepEqual(received, [{ value: 'mutation' }]);

  const fenced = deferred();
  const old = load(account, query, () => fenced.promise, { forceRefresh: true });
  invalidate(account, query);
  assert.equal(peek(account, query).stale, true);
  await load(account, query, async () => ({ value: 'new GET' }));
  fenced.resolve({ value: 'old GET' });
  await old;
  assert.deepEqual(peek(account, query).data, { value: 'new GET' });

  invalidate(account, query, { dropData: true });
  assert.equal(peek(account, query).hasData, false);
  unsubscribe();
});

test('switching accounts clears persisted data and fences late results even after switching back', async t => {
  const storage = mockStorage(t);
  const a = 'account-a';
  const b = 'account-b';
  const key = 'exerciseLibrary';
  const late = deferred();
  setWorkoutAccount(a);
  t.after(() => setWorkoutAccount(null));
  prime(a, key, [{ id: 'a-private' }]);
  assert.ok(storage.has(`workout:${a}:queries:v1`));
  const pending = load(a, key, () => late.promise, { forceRefresh: true });
  setWorkoutAccount(b);
  assert.equal(storage.has(`workout:${a}:queries:v1`), false);
  assert.equal(peek(b, key).hasData, false);
  prime(b, key, [{ id: 'b-private' }]);
  setWorkoutAccount(a);
  late.resolve([{ id: 'a-late-private' }]);
  await pending;
  assert.equal(peek(a, key).hasData, false);
  assert.equal(peek(b, key).hasData, false);
});

test('sessionStorage validates the envelope, falls back on denied storage, and ages rankings at Eastern midnight', t => {
  const storage = mockStorage(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-08T04:59:50Z') });
  const account = 'hydrate';
  const storageKey = `workout:${account}:queries:v1`;
  const ranked = 'rankedExercises:medium';
  prime(account, ranked, [{ id: 'pullup' }]);
  prime(account, 'exerciseLibrary', []);
  const persisted = storage.get(storageKey);
  const envelope = JSON.parse(persisted);
  assert.equal(envelope.entries[ranked].eastDateKey, '2026-03-07');

  function rehydrate(raw) {
    clearAccount(account);
    storage.set(storageKey, raw);
  }
  rehydrate(persisted);
  assert.deepEqual(peek(account, ranked).data, [{ id: 'pullup' }]);
  assert.equal(peek(account, 'exerciseLibrary').hasData, true);
  t.mock.timers.tick(10_000);
  assert.equal(peek(account, ranked).hasData, false);

  rehydrate(persisted);
  assert.equal(peek(account, ranked).hasData, false);
  assert.deepEqual(peek(account, 'exerciseLibrary').data, []);
  rehydrate(JSON.stringify({ ...envelope, accountId: 'another-account' }));
  assert.equal(peek(account, 'exerciseLibrary').hasData, false);
  rehydrate(JSON.stringify({ ...envelope, version: 2 }));
  assert.equal(peek(account, 'exerciseLibrary').hasData, false);
  envelope.entries.exerciseLibrary.updatedAt = Date.now() + 1;
  rehydrate(JSON.stringify(envelope));
  assert.equal(peek(account, 'exerciseLibrary').hasData, false);
  envelope.entries.exerciseLibrary.updatedAt = Date.now();
  envelope.entries.exerciseLibrary.data = { invalid: true };
  rehydrate(JSON.stringify(envelope));
  assert.equal(peek(account, 'exerciseLibrary').hasData, false);
  rehydrate('x'.repeat(513 * 1024));
  assert.equal(peek(account, 'exerciseLibrary').hasData, false);
  rehydrate('{ broken JSON');
  assert.equal(peek(account, 'exerciseLibrary').hasData, false);

  for (const method of ['getItem', 'setItem', 'removeItem']) {
    t.mock.method(sessionStorage, method, () => { throw new DOMException('Denied', 'SecurityError'); });
  }
  assert.equal(peek('denied', 'exerciseLibrary').hasData, false);
  assert.deepEqual(prime('denied', 'exerciseLibrary', []), []);
  assert.equal(peek('denied', 'exerciseLibrary').hasData, true);
  assert.doesNotThrow(() => clearAccount('denied'));
});

test('calendar, activity and weekly buckets evict least-recently-used entries', () => {
  for (const [prefix, limit] of [['calendarMonth', 12], ['activityLog', 12], ['weeklySummary', 16]]) {
    for (let index = 0; index < limit; index++) prime('bounded', `${prefix}:${index}`, index);
    assert.equal(peek('bounded', `${prefix}:0`).data, 0);
    prime('bounded', `${prefix}:${limit}`, limit);
    assert.equal(peek('bounded', `${prefix}:1`).hasData, false);
    assert.equal(peek('bounded', `${prefix}:0`).hasData, true);
    assert.equal(peek('another', `${prefix}:0`).hasData, false);
  }
});

test('confirmed exercise mutations patch current rows and invalidate all dependent budgets', async t => {
  mockStorage(t);
  const account = 'exercise-mutations';
  setWorkoutAccount(account);
  t.after(() => setWorkoutAccount(null));
  t.mock.method(globalThis, 'fetch', async (path, { method, body, headers }) => {
    assert.equal(headers['X-Workout-Account'], account);
    const value = JSON.parse(body);
    if (path === '/workout/exercises/preferences') return Response.json(value);
    if (path === '/workout/profile/settings') return Response.json(value);
    return Response.json({ id: method === 'POST' ? 'new' : 'pullup', ...value });
  });
  const dependent = ['selectableExercises', 'rankedExercises:low', 'rankedExercises:medium', 'rankedExercises:high', 'rankedExercises:all'];
  const populate = () => dependent.forEach(key => prime(account, key, []));
  const changed = () => dependent.forEach(key => assert.equal(peek(account, key).stale, true, key));

  prime(account, 'exerciseLibrary', [{ id: 'pullup', name: 'Pull-Up', favorite: false }]);
  prime(account, 'exercisePreferences', [{ exercise_id: 'pullup', is_enabled: true }]);
  populate();
  await updateExerciseMetadata('pullup', { favorite: true, user_working_weight: 15 });
  assert.deepEqual(peek(account, 'exerciseLibrary').data, [{ id: 'pullup', name: 'Pull-Up', favorite: true, user_working_weight: 15 }]);
  changed();

  populate();
  await updateExercisePreference('pullup', false);
  assert.deepEqual(peek(account, 'exercisePreferences').data, [{ exercise_id: 'pullup', is_enabled: false }]);
  changed();

  populate();
  await createExercise({ name: 'New exercise' });
  assert.deepEqual(peek(account, 'exerciseLibrary').data.map(exercise => exercise.id), ['new', 'pullup']);
  assert.equal(peek(account, 'exercisePreferences').stale, true);
  changed();

  populate();
  prime(account, 'weeklySummary:2026-12-13', {});
  const settings = { working_time_per_set_seconds: 110, weekly_set_targets: { Back: 8 } };
  await updateWorkoutProfileSettings(settings);
  assert.deepEqual(peek(account, 'profileSettings').data, settings);
  assert.equal(peek(account, 'selectableExercises').fresh, true);
  assert.equal(peek(account, 'weeklySummary:2026-12-13').stale, true);
  for (const key of dependent.slice(1)) assert.equal(peek(account, key).stale, true);
});

test('activity changes invalidate only matching dates and lift dependencies', async t => {
  mockStorage(t);
  const account = 'activity-mutations';
  setWorkoutAccount(account);
  t.after(() => setWorkoutAccount(null));
  t.mock.method(globalThis, 'fetch', async (path, { method, body }) => {
    if (method === 'DELETE') return new Response(null, { status: 204 });
    const data = JSON.parse(body);
    return Response.json({ ...data, id: 'activity-1' });
  });
  const dates = ['2026-10-04', '2026-11-15', '2026-12-13'];
  const logKey = date => `activityLog:all:none:${date.slice(0, 7)}-01:${date.slice(0, 7)}-31`;
  const monthKeys = date => [`calendarMonth:${date.slice(0, 7)}`, `weeklySummary:${date}`, logKey(date)];
  const exerciseKeys = ['selectableExercises', 'rankedExercises:low', 'rankedExercises:high'];
  const seed = () => {
    for (const date of dates) {
      prime(account, logKey(date), [{ id: 'activity-1', activity_type: 'run', date }]);
      for (const key of monthKeys(date).slice(0, 2)) prime(account, key, {});
    }
    for (const key of exerciseKeys) prime(account, key, []);
  };
  const stale = (keys, expected) => keys.forEach(key => assert.equal(peek(account, key).stale, expected, key));

  seed();
  await logRun({ date: dates[2] });
  stale(monthKeys(dates[2]), true);
  stale([...monthKeys(dates[1]), ...monthKeys(dates[0]), ...exerciseKeys], false);

  seed();
  await logMuayThai({ date: dates[0] });
  stale(monthKeys(dates[0]), true);
  stale([...monthKeys(dates[1]), ...monthKeys(dates[2]), ...exerciseKeys], false);

  for (const save of [saveSession, logLift]) {
    seed();
    await save({ date: dates[2], duration_minutes: 20 });
    stale([...monthKeys(dates[2]), ...exerciseKeys], true);
    stale([...monthKeys(dates[0]), ...monthKeys(dates[1])], false);
  }

  seed();
  await updateActivity('activity-1', { activity_type: 'run', date: dates[1] }, { date: dates[2], activity_type: 'run' });
  stale([...monthKeys(dates[1]), ...monthKeys(dates[2])], true);
  stale([...monthKeys(dates[0]), ...exerciseKeys], false);

  seed();
  await deleteActivity('activity-1', { date: dates[1], activity_type: 'run' });
  assert.deepEqual(peek(account, logKey(dates[1])).data, []);
  stale(monthKeys(dates[1]), true);
  stale([...monthKeys(dates[0]), ...monthKeys(dates[2]), ...exerciseKeys], false);

  seed();
  await deleteActivity('not-in-cache');
  stale([...dates.flatMap(monthKeys), ...exerciseKeys], true);
});

test('Sunday week keys deduplicate and complete monthly logs prime equivalent markers', async t => {
  const account = 'calendar-derived';
  setWorkoutAccount(account);
  t.after(() => setWorkoutAccount(null));
  const fetch = t.mock.method(globalThis, 'fetch', async path => path.includes('weekly-summary')
    ? Response.json({ week_start: '2026-12-13' })
    : Response.json([
      { date: '2026-02-02', activity_type: 'run' },
      { date: '2026-02-02', activity_type: 'run' },
      { date: '2026-02-02', activity_type: 'muay_thai' },
    ]));
  await Promise.all([getWeeklySummary('2026-12-13'), getWeeklySummary('2026-12-19')]);
  assert.equal(fetch.mock.callCount(), 1);
  await listActivityLog({ startDate: '2026-02-01', endDate: '2026-02-28', limit: null });
  const result = peek(account, 'calendarMonth:2026-02').data;
  assert.equal(result.days.length, 28);
  assert.deepEqual(result.days[1], { date: '2026-02-02', activities: ['run', 'muay_thai'], summary: 'Run, Muay Thai' });
  assert.equal(fetch.mock.callCount(), 2);
});

test('API distinguishes authentication from temporary errors and passes abort and keepalive options', async t => {
  const redirected = new Response(null);
  Object.defineProperties(redirected, { type: { value: 'opaqueredirect' }, status: { value: 0 } });
  const responses = [
    Response.json({ detail: 'Unauthorized' }, { status: 401 }),
    Response.json({ detail: 'Viewer' }, { status: 403 }),
    new Response('<html>Sign in</html>', { headers: { 'Content-Type': 'text/html' } }),
    redirected,
    Response.json({ detail: 'Unavailable' }, { status: 503 }),
    new Response(null, { status: 204 }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const failures = [];
  t.after(subscribeAuthFailure(failure => failures.push(failure)));
  const account = 'authorization';
  const epoch = accountEpoch(account);
  for (const [method, status, isAuthError] of [
    ['GET', 401, true], ['PATCH', 403, false], ['POST', 200, false], ['DELETE', 0, true], ['GET', 503, false],
  ]) {
    await assert.rejects(api.request(method, '/workout/bootstrap', null, { account }), { status, isAuthError });
  }
  assert.deepEqual(failures, [{ accountId: account, epoch, status: 401 }, { accountId: account, epoch, status: 0 }]);
  assert.ok(fetch.mock.calls.every(({ arguments: [, options] }) => options.redirect === 'manual'));
  const { signal } = new AbortController();
  assert.equal(await api.request('PUT', '/workout/session/active', {}, { signal, keepalive: true }), null);
  assert.equal(fetch.mock.calls.at(-1).arguments[1].signal, signal);
  assert.equal(fetch.mock.calls.at(-1).arguments[1].keepalive, true);
});

test('library defaults honor saved backend overrides including zero and an empty note', () => {
  const exercise = normalizeBackendExercise({
    user_sets: 4, user_rep_range: [5, 6], user_working_weight: 0, user_rest_seconds: 0, user_notes: '',
    sets: [3], reps: [8, 12], seeded_weight: { value: 30 }, rest_seconds: 90, notes: 'Seeded note',
  });
  assert.equal(exercise.defaultSets, 4);
  assert.deepEqual(exercise.repRange, [5, 6]);
  assert.equal(exercise.seedWeight, 0);
  assert.equal(exercise.restSeconds, 0);
  assert.equal(exercise.notes, '');
});

test('active session writer coalesces edits and immediately sends later keepalive progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const writes = [];
  const first = deferred();
  const second = deferred();
  const writer = createActiveSessionWriter((payload, options) => {
    writes.push({ payload, options });
    return writes.length === 1 ? first.promise : second.promise;
  });
  const payload = value => ({ session_id: 'session', progress: value });
  writer.queue(payload(1));
  t.mock.timers.tick(250);
  writer.queue(payload(2));
  t.mock.timers.tick(299);
  assert.deepEqual(writes, []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(writes.map(item => item.payload.progress), [2]);

  writer.queue(payload(3));
  writer.queue(payload(4));
  writer.flush({ keepalive: true });
  assert.deepEqual(writes.map(item => item.payload.progress), [2, 4]);
  assert.equal(writes[1].options.keepalive, true);
  const settled = writer.cancel('session');
  second.resolve();
  first.resolve();
  await settled;
});

test('cancel drops queued progress and lets completion or discard wait for the in-flight PUT', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const pending = deferred();
  const writer = createActiveSessionWriter(async payload => {
    sent.push(payload.progress?.round);
    await pending.promise;
    sent.push('server wrote active');
  });

  writer.queue({ session_id: 'session', progress: { round: 1 } });
  writer.cancel('session');
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(sent, []);

  writer.queue({ session_id: 'session', progress: { round: 2 } });
  writer.flush();
  await Promise.resolve();
  writer.queue({ session_id: 'session', progress: { round: 3, notes: '😅'.repeat(16_000) } });
  writer.flush({ keepalive: true });
  const discard = writer.cancel('session').then(() => sent.push('server cleared active'));
  assert.deepEqual(sent, [2]);
  pending.resolve();
  await discard;
  t.mock.timers.tick(500);
  assert.deepEqual(sent, [2, 'server wrote active', 'server cleared active']);
});

test('remote tab invalidation and foreground events notify only relevant subscribed views', t => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  });
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const channels = [];
  t.mock.method(globalThis, 'BroadcastChannel', function BroadcastChannel(name) {
    Object.defineProperty(this, 'onmessage', { value: null, writable: true });
    channels.push(this);
    assert.equal(name, 'workout-cache-sync');
    this.postMessage = t.mock.fn();
  });
  const events = [];
  const unsubscribe = subscribeRevalidate((id, matches) => {
    events.push(id === undefined ? 'visible' : [id, matches('rankedExercises:high')]);
  });
  t.after(unsubscribe);

  globalThis.window.dispatchEvent(new Event('focus'));
  globalThis.window.dispatchEvent(new Event('online'));
  assert.deepEqual(events, ['visible']);
  t.mock.timers.tick(15_000);
  globalThis.document.visibilityState = 'hidden';
  globalThis.document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(events, ['visible']);
  globalThis.document.visibilityState = 'visible';
  globalThis.document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(events, ['visible', 'visible']);

  prime('tabs', 'rankedExercises:high', []);
  prime('tabs', 'exerciseLibrary', []);
  broadcastInvalidation('tabs', 'queries', ['rankedExercises:*']);
  const message = channels[0].postMessage.mock.calls[0].arguments[0];
  channels[0].onmessage({ data: message });
  assert.equal(peek('tabs', 'rankedExercises:high').stale, true);
  assert.equal(peek('tabs', 'exerciseLibrary').fresh, true);
  assert.deepEqual(events.at(-1), ['tabs', true]);
});


test('storage hydration rejects private memory-only keys and invalid persistable shapes', t => {
  const storage = mockStorage(t);
  const account = 'strict-hydration';
  const entry = { updatedAt: Date.now(), eastDateKey: null, maxAgeMs: 120_000, freshMs: 60_000, invalidated: false };
  const entries = {
    exercisePreferences: { ...entry, data: [{ exercise_id: 'pullup', is_enabled: true }] },
    exerciseLibrary: { ...entry, data: null },
    selectableExercises: { ...entry, data: {} },
    profileSettings: { ...entry, data: [] },
    'rankedExercises:medium': { ...entry, data: null },
    'profileSettings:spoof': { ...entry, data: { working_time_per_set_seconds: 90, weekly_set_targets: {} } },
    'calendarMonth:2026-03': { ...entry, data: { days: [] } },
    'activityLog:all:none:2026-03-01:2026-03-31': { ...entry, data: [] },
    unknown: { ...entry, data: {} },
  };
  storage.set(`workout:${account}:queries:v1`, JSON.stringify({ version: 1, accountId: account, entries }));
  for (const key of Object.keys(entries)) assert.equal(peek(account, key).hasData, key === 'exercisePreferences', key);
});

test('a late authentication failure carries the original epoch even after the same account signs back in', async t => {
  const account = 'same-account';
  setWorkoutAccount(account);
  t.after(() => setWorkoutAccount(null));
  const gate = deferred();
  t.mock.method(globalThis, 'fetch', () => gate.promise);
  const events = [];
  t.after(subscribeAuthFailure(event => {
    events.push(event);
    if (getWorkoutAccount() === event.accountId && isAccountEpoch(event.accountId, event.epoch)) setWorkoutAccount(null);
  }));
  const epoch = accountEpoch(account);
  const request = api.request('PUT', '/workout/session/active', {});
  setWorkoutAccount(null);
  setWorkoutAccount(account);
  prime(account, 'exerciseLibrary', [{ id: 'private' }]);
  gate.resolve(Response.json({}, { status: 401 }));
  await assert.rejects(request, { isAuthError: true });
  assert.deepEqual(events, [{ accountId: account, epoch, status: 401 }]);
  assert.equal(getWorkoutAccount(), account);
  assert.deepEqual(peek(account, 'exerciseLibrary').data, [{ id: 'private' }]);
});

test('metadata PATCHes for one exercise serialize across failure while other exercises can write', async t => {
  setWorkoutAccount('metadata-writes');
  t.after(() => setWorkoutAccount(null));
  const gate = deferred();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, { body }) => {
    const data = JSON.parse(body);
    calls.push([path.split('/').at(-1), data]);
    if (data.favorite) return gate.promise;
    return Response.json({ id: path.split('/').at(-1), ...data });
  });
  const favorite = updateExerciseMetadata('pullup', { favorite: true });
  const defaults = updateExerciseMetadata('pullup', { user_sets: 6 });
  await updateExerciseMetadata('pushdown', { user_sets: 4 });
  assert.deepEqual(calls, [['pullup', { favorite: true }], ['pushdown', { user_sets: 4 }]]);
  gate.resolve(Response.json({}, { status: 503 }));
  await assert.rejects(favorite, { status: 503 });
  assert.deepEqual(await defaults, { id: 'pullup', user_sets: 6 });
  assert.deepEqual(calls.at(-1), ['pullup', { user_sets: 6 }]);
});


test('a ranked request that straddles Eastern midnight fetches a current-day result', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-08T04:59:59Z') });
  const result = deferred();
  const account = 'midnight-in-flight';
  const key = 'rankedExercises:medium';
  const fetcher = t.mock.fn(() => fetcher.mock.callCount() === 0 ? result.promise : [{ id: 'current' }]);
  const pending = load(account, key, fetcher);
  await Promise.resolve();
  t.mock.timers.tick(1000);
  result.resolve([{ id: 'previous' }]);
  assert.deepEqual(await pending, [{ id: 'current' }]);
  assert.deepEqual(peek(account, key).data, [{ id: 'current' }]);
  assert.equal(fetcher.mock.callCount(), 2);
});
