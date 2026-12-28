import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const supabase = vi.hoisted(() => ({ session: null, clients: 0, listeners: [] }));
vi.mock('../supabase.js', () => ({
  getClient: () => {
    supabase.clients += 1;
    return { auth: {
      getSession: async () => ({ data: { session: supabase.session } }),
      onAuthStateChange: (callback) => {
        supabase.listeners.push(callback);
        queueMicrotask(() => callback('INITIAL_SESSION', supabase.session));
        return { data: { subscription: { unsubscribe() {} } } };
      },
    } };
  },
}));

const KEY = 'sb-project-auth-token';
const sam = { user: { id: 'u1', email: 'sam@example.test', user_metadata: { full_name: 'Sam' } }, access_token: 'token-sam' };
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const tracked = () => fetch.mock.calls.filter(([url]) => url.endsWith('/track/events')).map(([, { headers, body }]) => ({ headers, type: JSON.parse(body).event_type }));
let hint, identity, RouteAnalytics;

function Who() {
  const { status, profile } = identity.useCommonsIdentity();
  return <output>{status}:{profile?.display_name || ''}</output>;
}
function home() {
  return render(<MemoryRouter><RouteAnalytics /><Who /></MemoryRouter>);
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('VITE_SUPABASE_URL', 'https://project.supabase.co');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
  localStorage.clear();
  Object.assign(supabase, { session: null, clients: 0, listeners: [] });
  hint = await import('./authHint.js');
  identity = await import('../components/commonsIdentity.js');
  RouteAnalytics = (await import('../analytics/RouteAnalytics.jsx')).default;
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  localStorage.clear(); window.history.replaceState({}, '', '/');
});

it('keeps Supabase unloaded for a signed-out visitor, who is still counted', async () => {
  localStorage.setItem('commons.last-profile', '{}');
  home();
  expect(screen.getByText('signed-out:')).toBeInTheDocument();
  await waitFor(() => expect(tracked()).toHaveLength(1));
  await settle();
  expect(tracked()[0].type).toBe('pageview');
  expect(tracked()[0].headers.Authorization).toBeUndefined();
  expect(supabase.clients).toBe(0);
  expect(localStorage.getItem('commons.last-profile')).toBeNull();
  await expect(identity.accountRequest('')).rejects.toThrow('Sign in to manage your account.');
});

it('loads Supabase at once for a stored session', async () => {
  localStorage.setItem(KEY, '{}');
  supabase.session = sam;
  home();
  expect(screen.getByText('loading:')).toBeInTheDocument();
  expect(await screen.findByText('signed-in:Sam')).toBeInTheDocument();
  await waitFor(() => expect(tracked()[0]?.headers.Authorization).toBe('Bearer token-sam'));
});

it.each([
  ['another tab signs in', () => window.dispatchEvent(new StorageEvent('storage'))],
  ['the tab comes back into view', () => document.dispatchEvent(new Event('visibilitychange'))],
  ['the page returns from the back/forward cache', () => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))],
])('follows the session when %s', async (_name, wake) => {
  home();
  await waitFor(() => expect(tracked()).toHaveLength(1));
  act(wake);
  await settle();
  expect(supabase.clients).toBe(0);
  localStorage.setItem(KEY, '{}');
  supabase.session = sam;
  act(wake);
  expect(await screen.findByText('signed-in:Sam')).toBeInTheDocument();
  await waitFor(() => expect(tracked().at(-1)).toMatchObject({ type: 'activity', headers: { Authorization: 'Bearer token-sam' } }));
});

it('follows a client that another part of the page creates', async () => {
  home();
  await settle();
  act(() => hint.noteAuthClientCreated());
  await waitFor(() => expect(supabase.listeners).toHaveLength(2));
  act(() => supabase.listeners.forEach((listener) => listener('SIGNED_IN', sam)));
  expect(screen.getByText('signed-in:Sam')).toBeInTheDocument();
});

it('loads Supabase when it cannot rule a session out', () => {
  expect(hint.mayHaveSession()).toBe(false);
  window.history.replaceState({}, '', '/#access_token=x');
  expect(hint.mayHaveSession()).toBe(true);
  window.history.replaceState({}, '', '/');
  expect(hint.mayHaveSession('')).toBe(true);
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
  expect(hint.mayHaveSession()).toBe(true);
});
