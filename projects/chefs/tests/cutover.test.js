// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://chefs.cozycommons.dev/" }
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { legacy, canBridge } = vi.hoisted(() => ({ legacy: vi.fn(), canBridge: vi.fn() }));
vi.mock('../frontend/src/legacy.js', async (original) => ({ ...await original(), legacy, canBridge }));

const user = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
const imported = `chefs.legacy-cooks-imported:${user}`;
const cookId = (sequence) => `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
const cookOf = (sequence, fan = false) => ({
  id: cookId(sequence), technique: 'roast', equipment: fan ? 'oven:fan' : 'oven:still',
  started_at: new Date(Date.UTC(2026, 11, sequence)).toISOString(), setup: { fan }, readings: [[0, 4], [10, 19], [25, 45]],
});
const localOf = (cook) => ({ id: cook.id, form: cook.setup, startedAt: Date.parse(cook.started_at), readings: cook.readings });

let appsUser, bridge, server, tombstones, calls, page, putStatus;
beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('chefs.legacy-imported', '1'); // preferences were copied on an earlier visit
  [appsUser, server, tombstones, calls, putStatus] = [user, new Map(), new Map(), [], () => 204];
  bridge = { user, cooks: [cookOf(1), cookOf(2, true)] };
  canBridge.mockReturnValue(true);
  legacy.mockReset().mockImplementation(async (operation, { userId, equipment } = {}) => {
    if (!bridge) throw new Error('Commons is unavailable.');
    if (operation === 'profile') return bridge.user && { user_id: bridge.user, display_name: 'Cook' };
    if (userId !== bridge.user) throw new Error('Your account changed. Reload Cozy Chefs.');
    if (operation === 'list') return bridge.cooks.filter((cook) => cook.equipment === equipment);
    return null;
  });
  vi.stubGlobal('fetch', vi.fn(async (path, { method = 'GET', headers, body } = {}) => {
    calls.push(`${method} ${path}`);
    if (path === '/api/chefs/health') return Response.json({ user: appsUser, role: appsUser ? 'member' : 'public' });
    if (path === '/_commons/logout') return new Response(null, { status: 204 });
    expect(headers['X-Chefs-Account']).toBe(user);
    const url = new URL(path, location.origin);
    const equipment = url.searchParams.get('equipment');
    if (method === 'PUT') {
      const cook = JSON.parse(body);
      const status = putStatus(cook);
      if (status !== 204) return Response.json({ detail: 'Try again.' }, { status });
      if (url.searchParams.get('source') === 'legacy' && Date.parse(cook.started_at) <= tombstones.get(cook.equipment)) {
        return Response.json({ forgotten: true });
      }
      if (!server.has(cook.id)) server.set(cook.id, cook);
      return new Response(null, { status });
    }
    if (method === 'DELETE') {
      tombstones.set(equipment, Date.now());
      for (const cook of server.values()) if (cook.equipment === equipment) server.delete(cook.id);
      return new Response(null, { status: 204 });
    }
    return Response.json([...server.values()].filter((cook) => cook.equipment === equipment));
  }));
  page = { origin: location.origin, hostname: location.hostname, pathname: '/chefs/roast', search: '?a=1', hash: '#plan',
    href: `${location.origin}/chefs/roast?a=1#plan`, assign: vi.fn(), reload: vi.fn() };
  vi.stubGlobal('location', page);
});
afterEach(() => { vi.unstubAllGlobals(); });

// A fresh page load: module state is gone, browser storage stays.
async function visit() {
  vi.resetModules();
  const [identity, { restoreLegacyPreferences }, cooks] = await Promise.all([
    import('../frontend/src/identity.js'), import('../frontend/src/legacy.js'), import('../frontend/src/cooks.js'),
  ]);
  const state = await identity.initializeIdentity();
  await restoreLegacyPreferences(state);
  return { identity, state, cooks };
}
// What the roast page does when it opens: the account's own cooks first, then the old account's.
async function sync(cooks) {
  const native = await cooks.syncCooks();
  const imported = await cooks.importCooks();
  return [false, true].filter((fan) => native.includes(fan) || imported.includes(fan));
}
function holdBridge(operation) {
  const answer = legacy.getMockImplementation();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  legacy.mockImplementation(async (name, args) => {
    if (name === operation) await held;
    return answer(name, args);
  });
  return release;
}
const keptIds = (cooks) => cooks.load(cooks.COOKS_KEY, []).map((cook) => cook.id);
const puts = () => calls.filter((call) => call.startsWith('PUT'));

it('signs in on the Apps site and comes back to the same screen', async () => {
  [appsUser, bridge] = [null, null];
  const { identity, state } = await visit();
  expect(state.status).toBe('signed-out');
  await identity.signInToCommons();
  expect(page.assign.mock.calls).toEqual([['/_commons/login']]);
  expect(calls).not.toContain('POST /_commons/logout');
  Object.assign(page, { pathname: '/', search: '', hash: '', href: `${page.origin}/` });
  const replace = vi.spyOn(history, 'replaceState').mockImplementation(() => {});
  identity.restoreSignInLocation();
  expect(String(replace.mock.lastCall[2])).toBe('https://chefs.cozycommons.dev/chefs/roast?a=1#plan');
  replace.mockClear();
  identity.restoreSignInLocation();
  expect(replace).not.toHaveBeenCalled();
  replace.mockRestore();
});

it('ends an Apps session before switching accounts, without a reload in between', async () => {
  const { identity } = await visit();
  await identity.signInToCommons();
  expect(calls).toContain('POST /_commons/logout');
  expect(page.reload).not.toHaveBeenCalled();
  expect(page.assign.mock.calls).toEqual([['/_commons/login']]);
});

it('keeps an open legacy session, and leaves it open when signing in to Apps', async () => {
  appsUser = null;
  const { identity, state } = await visit();
  expect(state).toMatchObject({ status: 'signed-in', legacy: true, user: { id: user } });
  await identity.signInToCommons();
  expect(legacy).not.toHaveBeenCalledWith('logout', expect.anything());
  expect(page.assign.mock.calls).toEqual([['/_commons/login']]);
});

it('never falls back to the legacy session once this browser has used Apps', async () => {
  await visit();
  appsUser = null;
  const { state } = await visit();
  expect(state.status).toBe('signed-out');
});

it('imports the matching legacy account once', async () => {
  const { cooks } = await visit();
  expect(await sync(cooks)).toEqual([false, true]);
  expect([...server.values()]).toEqual(bridge.cooks);
  expect(cooks.load(cooks.COOKS_KEY).map((cook) => cook.id)).toEqual([cookId(1), cookId(2)]);
  expect(localStorage.getItem(imported)).toBe('1');

  legacy.mockClear();
  calls.length = 0;
  expect(await sync((await visit()).cooks)).toEqual([]);
  expect(legacy).not.toHaveBeenCalledWith('profile');
  expect(puts()).toEqual([]);
});

it.each([['another account', other], ['nobody', null]])('imports nothing when Commons is signed in as %s', async (_, account) => {
  bridge.user = account;
  const { cooks } = await visit();
  expect(await sync(cooks)).toEqual([]);
  expect(legacy).not.toHaveBeenCalledWith('list', expect.anything());
  expect(puts()).toEqual([]);
  expect(localStorage.getItem(imported)).toBeNull();
});

it('stops if Commons switches accounts between the profile and the cooks', async () => {
  const { cooks } = await visit();
  const answer = legacy.getMockImplementation();
  legacy.mockImplementation(async (operation, args) => {
    const value = await answer(operation, args);
    if (operation === 'profile') bridge.user = other;
    return value;
  });
  expect(await sync(cooks)).toEqual([]);
  expect(puts()).toEqual([]);
  expect(localStorage.getItem(imported)).toBeNull();
});

it('tries again on the next visit when one upload fails', async () => {
  putStatus = (cook) => cook.id === cookId(2) ? 503 : 204;
  const first = await visit();
  expect(await sync(first.cooks)).toEqual([false]);
  expect([...server.keys()]).toEqual([cookId(1)]);
  expect(localStorage.getItem(imported)).toBeNull();

  putStatus = () => 204;
  expect(await sync((await visit()).cooks)).toEqual([true]);
  expect([...server.keys()]).toEqual([cookId(1), cookId(2)]);
  expect(localStorage.getItem(imported)).toBe('1');
});

it('syncs the Apps cooks as usual when the bridge fails', async () => {
  bridge = null;
  server.set(cookId(3), cookOf(3));
  const { cooks } = await visit();
  expect(await sync(cooks)).toEqual([false]);
  expect(cooks.load(cooks.COOKS_KEY).map((cook) => cook.id)).toEqual([cookId(3)]);
  expect(localStorage.getItem(imported)).toBeNull();
});

it('uploads cooks this browser kept only for the same legacy account, even without the bridge', async () => {
  bridge = null;
  localStorage.setItem(`chefs.roast.cooks:commons:${user}`, JSON.stringify([localOf(cookOf(4))]));
  localStorage.setItem(`chefs.roast.cooks:commons:${other}`, JSON.stringify([localOf(cookOf(5))]));
  await sync((await visit()).cooks);
  expect([...server.values()]).toEqual([cookOf(4)]);
  expect(localStorage.getItem(imported)).toBeNull();
});

it('does not bring back an oven that was forgotten before the import finished', async () => {
  const cooksKept = bridge.cooks;
  bridge = null;
  const { cooks } = await visit();
  await sync(cooks);
  await cooks.forgetCooks(false);
  bridge = { user, cooks: cooksKept };
  expect(await sync((await visit()).cooks)).toEqual([true]);
  expect([...server.keys()]).toEqual([cookId(2)]);
  expect(localStorage.getItem(imported)).toBe('1');
});

it('keeps a cook finished while the import was running', async () => {
  const release = holdBridge('profile');
  const { cooks } = await visit();
  const syncing = sync(cooks);
  const { id } = cooks.keepCook({ form: { fan: false }, startedAt: Date.UTC(2026, 11, 20), readings: [[0, 4]] });
  release();
  await syncing;
  expect(keptIds(cooks)).toEqual([cookId(1), cookId(2), id]);
});

it('merges the Apps cooks without waiting for the bridge', async () => {
  server.set(cookId(3), cookOf(3));
  const release = holdBridge('profile');
  const { cooks } = await visit();
  expect(await cooks.syncCooks()).toEqual([false]);
  expect(legacy).not.toHaveBeenCalled();
  const importing = cooks.importCooks();
  expect(cooks.importCooks()).toBe(importing);
  expect(keptIds(cooks)).toEqual([cookId(3)]);
  release();
  expect(await importing).toEqual([false, true]);
  expect(keptIds(cooks)).toEqual([cookId(1), cookId(2), cookId(3)]);
});

it('marks legacy uploads, and uploads this browser\'s own legacy cooks once without a usable bridge', async () => {
  canBridge.mockReturnValue(false);
  const key = `chefs.roast.cooks:commons:${user}`;
  localStorage.setItem(key, JSON.stringify([localOf(cookOf(4))]));
  expect(await sync((await visit()).cooks)).toEqual([false]);
  expect(puts()).toEqual([`PUT /api/chefs/cooks/${cookId(4)}?source=legacy`]);
  await sync((await visit()).cooks);
  expect(puts()).toHaveLength(1);
  // A legacy tab that was still open kept one more after the import.
  localStorage.setItem(key, JSON.stringify([localOf(cookOf(4)), localOf(cookOf(5))]));
  localStorage.setItem(imported, '1');
  await sync((await visit()).cooks);
  expect(puts().slice(1)).toEqual([`PUT /api/chefs/cooks/${cookId(5)}?source=legacy`]);
  expect(legacy).not.toHaveBeenCalled();
});

it('an unreadable local legacy cook does not stop the bridge import', async () => {
  localStorage.setItem(`chefs.roast.cooks:commons:${user}`, '[{"id":"x"}]');
  await sync((await visit()).cooks);
  expect([...server.keys()]).toEqual([cookId(1), cookId(2)]);
});

it('does not import an oven that another device has forgotten', async () => {
  tombstones.set('oven:still', Date.UTC(2026, 11, 26));
  const { cooks } = await visit();
  expect(await sync(cooks)).toEqual([true]);
  expect([...server.keys()]).toEqual([cookId(2)]);
  expect(keptIds(cooks)).toEqual([cookId(2)]);
  expect(localStorage.getItem(imported)).toBe('1');
});

it('forgetting an oven while the bridge is still answering keeps its cooks out', async () => {
  const release = holdBridge('list');
  const { cooks } = await visit();
  const syncing = sync(cooks);
  await vi.waitFor(() => expect(legacy).toHaveBeenCalledWith('list', expect.anything()));
  await cooks.forgetCooks(false);
  expect(calls.at(-1)).toBe('DELETE /api/chefs/cooks?equipment=oven:still');
  release();
  expect(await syncing).toEqual([true]);
  expect([...server.keys()]).toEqual([cookId(2)]);
  expect(keptIds(cooks)).toEqual([cookId(2)]);
});

// Holds matching requests until released, and reports how many are waiting.
function holdRequests(matches) {
  const send = fetch.getMockImplementation();
  const waiting = [];
  fetch.mockImplementation(async (path, init) => {
    if (matches(path, init?.method ?? 'GET')) await new Promise((resolve) => { waiting.push(resolve); });
    return send(path, init);
  });
  return waiting;
}

it.each(['import', 'native sync'])('a forget during %s uploads is sent after them and wins', async (kind) => {
  if (kind === 'native sync') {
    bridge = null;
    localStorage.setItem(`chefs.roast.cooks:apps:${user}`, JSON.stringify([localOf(cookOf(1)), localOf(cookOf(2, true))]));
  }
  const waiting = holdRequests((_, method) => method === 'PUT');
  const { cooks } = await visit();
  const syncing = sync(cooks);
  await vi.waitFor(() => expect(waiting).toHaveLength(2));
  cooks.save(cooks.COOKS_KEY, cooks.load(cooks.COOKS_KEY, []).filter((cook) => cook.form.fan)); // as the page does
  const forgetting = cooks.forgetCooks(false);
  await Promise.resolve();
  expect(calls.some((call) => call.startsWith('DELETE'))).toBe(false);
  waiting.forEach((release) => release());
  await Promise.all([forgetting, syncing]);
  expect([...server.keys()]).toEqual([cookId(2)]);
  expect(keptIds(cooks)).toEqual([cookId(2)]);
});

it('a sync that has already read an oven drops it when it is forgotten meanwhile', async () => {
  bridge = null;
  server.set(cookId(3), cookOf(3));
  localStorage.setItem(`chefs.roast.cooks:apps:${user}`, JSON.stringify([localOf(cookOf(2, true))]));
  const waiting = holdRequests((_, method) => method === 'PUT');
  const { cooks } = await visit();
  const syncing = cooks.syncCooks();
  await vi.waitFor(() => expect(waiting).toHaveLength(1)); // both lists have answered
  const forgetting = cooks.forgetCooks(false);
  waiting[0]();
  await Promise.all([forgetting, syncing]);
  expect(keptIds(cooks)).toEqual([cookId(2)]);
  expect([...server.keys()]).toEqual([cookId(2)]);
});

it('a sync waits for a forget that is still being sent', async () => {
  server.set(cookId(3), cookOf(3));
  bridge = null;
  const waiting = holdRequests((_, method) => method === 'DELETE');
  const { cooks } = await visit();
  const forgetting = cooks.forgetCooks(false);
  const syncing = sync(cooks);
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  waiting[0]();
  await Promise.all([forgetting, syncing]);
  expect(keptIds(cooks)).toEqual([]);
});

const legacyWrites = () => legacy.mock.calls.filter(([operation]) => operation === 'save' || operation === 'forget');
const finished = { form: { fan: false }, startedAt: Date.UTC(2026, 11, 20), readings: [[0, 4]] };

it('a legacy tab stops writing to the old store as soon as another tab uses Apps', async () => {
  appsUser = null;
  const { identity, cooks } = await visit();
  await cooks.uploadCook(cooks.keepCook(finished));
  expect(legacyWrites()).toHaveLength(1);
  localStorage.setItem('chefs.apps-session', '1');
  window.dispatchEvent(new StorageEvent('storage', { key: 'chefs.apps-session', newValue: '1' }));
  expect(identity.legacySession()).toBeNull();
  expect((await identity.initializeIdentity()).status).toBe('signed-out');
  await expect(identity.legacyWrite('save', {})).rejects.toThrow('Your account changed');
  expect(legacyWrites()).toHaveLength(1);
});

it.each(['uploadCook', 'forgetCooks', 'syncCooks'])('%s checks for Apps itself when a legacy tab missed the event', async (action) => {
  appsUser = null;
  const { identity, cooks } = await visit();
  const saved = cooks.keepCook(finished);
  localStorage.setItem('chefs.apps-session', '1');
  await expect(cooks[action](action === 'uploadCook' ? saved : false)).rejects.toThrow('Your account changed');
  expect(legacyWrites()).toEqual([]);
  expect(identity.legacySession()).toBeNull();
  // The cook stays in this browser, and the Apps account picks it up from there.
  appsUser = user;
  await sync((await visit()).cooks);
  expect(server.has(saved.id)).toBe(action !== 'forgetCooks');
});

it('does not open a legacy session if Apps was used while the bridge answered', async () => {
  appsUser = null;
  const release = holdBridge('profile');
  const visiting = visit();
  await vi.waitFor(() => expect(legacy).toHaveBeenCalled());
  localStorage.setItem('chefs.apps-session', '1');
  release();
  expect((await visiting).state.status).toBe('signed-out');
});

it('carries a roast in progress and the fitted ovens over to the same person\'s Apps account, once', async () => {
  const [roast, ovens] = ['{"startedAt":1,"readings":[[0,4]]}', '{"still":{"h":24}}'];
  bridge = null;
  localStorage.setItem(`chefs.roast.cook:commons:${user}`, roast);
  localStorage.setItem(`chefs.roast.oven:commons:${user}`, ovens);
  localStorage.setItem(`chefs.roast.cook:commons:${other}`, '{"startedAt":2}');
  const { cooks } = await visit();
  expect(cooks.load('chefs.roast.cook')).toEqual(JSON.parse(roast));
  expect(cooks.load('chefs.roast.oven')).toEqual(JSON.parse(ovens));
  expect(localStorage.getItem(`chefs.roast.cook:commons:${user}`)).toBe(roast);
  cooks.save('chefs.roast.cook', null); // ended
  cooks.save('chefs.roast.oven', { still: { h: 30 } });
  const next = await visit();
  expect(next.cooks.load('chefs.roast.cook')).toBeNull();
  expect(next.cooks.load('chefs.roast.oven')).toEqual({ still: { h: 30 } });
});
