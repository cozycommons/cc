import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { followSession, syncSessionAcrossTabs, useAccountKey } from './sessionSync.js';

const KEY = 'sb-project-auth-token';
const session = (id, token = `token-${id}`, user = {}) => ({
  access_token: token, refresh_token: `refresh-${id}`, token_type: 'bearer', expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id, email: `${id}@example.test`, user_metadata: { full_name: id }, ...user },
});
// What another tab leaves behind. No supabase-js broadcast arrives, as in a suspended tab.
const store = (value) => (value ? localStorage.setItem(KEY, JSON.stringify(value)) : localStorage.removeItem(KEY));
const storage = (key = KEY) => window.dispatchEvent(new StorageEvent('storage', { key }));
const pageshow = (persisted) => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted }));
const pathways = [
  ['a storage event', () => storage()],
  ['returning to the tab', () => document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))],
  ['a back/forward cache restore', () => pageshow(true)],
];

let client;
async function open(initial) {
  store(initial);
  const { getClient } = await import('../supabase.js');
  client = getClient();
  return client;
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('VITE_SUPABASE_URL', 'https://project.supabase.co');
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'test-anon-key');
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  localStorage.clear();
});
afterEach(async () => {
  cleanup();
  await client?.auth.stopAutoRefresh?.();
  client = null;
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  localStorage.clear();
});

it.each(pathways)('the header identity follows sign-in, account switch and sign-out after %s', async (_name, wake) => {
  await open(null);
  const { useCommonsIdentity } = await import('../components/commonsIdentity.js');
  const { result } = renderHook(() => useCommonsIdentity());
  await waitFor(() => expect(result.current.status).toBe('signed-out'));
  store(session('ana')); act(wake);
  await waitFor(() => expect(result.current).toMatchObject({ status: 'signed-in', user: { id: 'ana' } }));
  store(session('ben')); act(wake);
  await waitFor(() => expect(result.current).toMatchObject({ user: { id: 'ben' }, profile: { display_name: 'ben' } }));
  store(null); act(wake);
  await waitFor(() => expect(result.current).toMatchObject({ status: 'signed-out', user: null }));
});

it.each(pathways)('arcade pages follow sign-in, account switch and sign-out after %s', async (_name, wake) => {
  const supabase = await open(null);
  const { useArcadeSession } = await import('../arcade/useArcadeSession.js');
  const { result } = renderHook(() => useArcadeSession(supabase));
  expect(result.current).toBeUndefined();
  await waitFor(() => expect(result.current).toBeNull());
  store(session('ana')); act(wake);
  await waitFor(() => expect(result.current?.user.id).toBe('ana'));
  store(session('ben')); act(wake);
  await waitFor(() => expect(result.current?.user.id).toBe('ben'));
  store(session('guest', 'token-guest', { is_anonymous: true })); act(wake);
  await waitFor(() => expect(result.current).toBeNull());
});

function fakeClient(initial) {
  const listeners = new Set();
  const auth = {
    getSession: vi.fn(async () => ({ data: { session: JSON.parse(localStorage.getItem(KEY)) }, error: null })),
    onAuthStateChange: (callback) => { listeners.add(callback); return { data: { subscription: { id: 's', unsubscribe: () => listeners.delete(callback) } } }; },
  };
  const emit = (event, value) => [...listeners].forEach((listener) => listener(event, value));
  store(initial);
  syncSessionAcrossTabs({ auth });
  const heard = vi.fn();
  const { data: { subscription } } = auth.onAuthStateChange(heard);
  emit('INITIAL_SESSION', initial);
  heard.mockClear();
  return { auth, emit, heard, subscription };
}
const flush = () => act(async () => {});

it('stays quiet for the same account, other storage keys and ordinary page loads', async () => {
  const { auth, heard } = fakeClient(session('ana'));
  store(session('ana', 'refreshed-elsewhere'));
  storage();
  document.dispatchEvent(new Event('visibilitychange'));
  pageshow(true);
  store(session('ben'));
  storage('theme');
  pageshow(false);
  await flush();
  expect(auth.getSession).not.toHaveBeenCalled();
  expect(heard).not.toHaveBeenCalled();
});

it('reports a change once when several wake events arrive together', async () => {
  const { auth, heard } = fakeClient(session('ana'));
  store(null);
  pathways.forEach(([, wake]) => wake());
  await flush();
  expect(auth.getSession).toHaveBeenCalledOnce();
  expect(heard).toHaveBeenCalledExactlyOnceWith('SIGNED_OUT', null);
});

it('stays quiet when storage cannot be read', async () => {
  const { auth, heard } = fakeClient(session('ana'));
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('Blocked', 'SecurityError'); });
  document.dispatchEvent(new Event('visibilitychange'));
  await flush();
  expect(auth.getSession).not.toHaveBeenCalled();
  expect(heard).not.toHaveBeenCalled();
});

it('reports an in-place upgrade from an anonymous session with the same id', async () => {
  const { heard } = fakeClient(session('guest', 'token-anon', { is_anonymous: true }));
  const upgraded = session('guest', 'token-real', { is_anonymous: false });
  store(upgraded);
  storage();
  await flush();
  expect(heard).toHaveBeenCalledExactlyOnceWith('SIGNED_IN', upgraded);
});

it('leaves the change to supabase-js when it reports one first', async () => {
  const { auth, emit, heard } = fakeClient(session('ana'));
  const ben = session('ben');
  let answer;
  auth.getSession.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  store(ben);
  storage();
  emit('SIGNED_IN', ben);
  answer({ data: { session: ben }, error: null });
  await flush();
  expect(heard).toHaveBeenCalledExactlyOnceWith('SIGNED_IN', ben);
});

it('corrects an outdated broadcast', async () => {
  const { emit, heard } = fakeClient(session('ana'));
  store(null);
  emit('SIGNED_IN', session('ana'));
  await flush();
  expect(heard).toHaveBeenLastCalledWith('SIGNED_OUT', null);
});

it('does not treat a failed refresh as a sign-out', async () => {
  const { auth, heard } = fakeClient(session('ana'));
  auth.getSession.mockResolvedValue({ data: { session: null }, error: new Error('offline') });
  store(session('ben'));
  storage();
  await flush();
  expect(auth.getSession).toHaveBeenCalled();
  expect(heard).not.toHaveBeenCalled();
});

it('stops calling an unsubscribed listener, and one failing listener does not block the rest', async () => {
  const { auth, heard, subscription } = fakeClient(session('ana'));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const later = vi.fn();
  auth.onAuthStateChange(() => { throw new Error('broken page'); });
  auth.onAuthStateChange(later);
  subscription.unsubscribe();
  store(null);
  storage();
  await flush();
  expect(heard).not.toHaveBeenCalled();
  expect(later).toHaveBeenCalledWith('SIGNED_OUT', null);
  expect(error).toHaveBeenCalled();
});

it('ignores a first session that resolves after a newer auth event', async () => {
  let answer, listener;
  const unsubscribe = vi.fn();
  const callback = vi.fn();
  const stop = followSession({ auth: {
    getSession: () => new Promise((resolve) => { answer = resolve; }),
    onAuthStateChange: (next) => { listener = next; return { data: { subscription: { unsubscribe } } }; },
  } }, callback);
  listener('SIGNED_OUT', null);
  answer({ data: { session: session('ana') }, error: null });
  await flush();
  expect(callback).toHaveBeenCalledExactlyOnceWith(null, null);
  stop();
  listener('SIGNED_IN', session('ben'));
  expect(callback).toHaveBeenCalledOnce();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('changes the account key only when an account leaves', () => {
  const { result, rerender } = renderHook(({ id }) => useAccountKey(id), { initialProps: { id: undefined } });
  const keys = ['ana', 'ana', 'ben', null, 'ben'].map((id) => { rerender({ id }); return result.current; });
  expect(keys).toEqual([0, 0, 1, 2, 2]);
});
