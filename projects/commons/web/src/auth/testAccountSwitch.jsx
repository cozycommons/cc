import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';

export const SESSION_KEY = 'sb-project-auth-token';
export const sessionFor = (id, token = `token-${id}`, user = {}) => ({
  access_token: token, refresh_token: `refresh-${id}`, token_type: 'bearer', expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id, email: `${id}@example.test`, user_metadata: { full_name: id }, ...user },
});
// What another tab leaves behind. No supabase-js broadcast arrives, as in a suspended tab.
export const storeSession = (value) => (value ? localStorage.setItem(SESSION_KEY, JSON.stringify(value)) : localStorage.removeItem(SESSION_KEY));
export const storageEvent = (key = SESSION_KEY) => window.dispatchEvent(new StorageEvent('storage', { key }));

// Call in beforeEach, then import the page or supabase.js, so each test gets a new real Supabase client.
export function newTab() {
  vi.resetModules();
  vi.stubEnv('VITE_API_URL', 'https://api.example.test');
  vi.stubEnv('VITE_SUPABASE_URL', 'https://project.supabase.co');
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'test-anon-key');
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  localStorage.clear();
}
export async function closeTab() {
  const { getClient } = await import('../supabase.js');
  await getClient().auth.stopAutoRefresh();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  localStorage.clear();
}

// Answers each request for the account whose token it carries. hold(id) keeps that account waiting until release().
function accountServer(answer) {
  const gates = new Map();
  const senders = [];
  vi.stubGlobal('fetch', vi.fn(async (url, { headers } = {}) => {
    const id = /^Bearer token-(.+)$/.exec(new Headers(headers).get('Authorization'))?.[1] ?? null;
    senders.push(id);
    await gates.get(id)?.promise;
    const body = answer(new URL(url).pathname, id) ?? {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  return {
    senders,
    hold: (id) => gates.set(id, Promise.withResolvers()),
    release: (id) => act(async () => { gates.get(id).resolve(); }),
  };
}

// Registers the tests every page with account data needs. `load` imports the page, `answer(path, id)` returns the
// API's reply for account `id`, and `owned(id)` is text only that account's page shows.
export function testAccountSwitch(name, { path, load, answer, owned }) {
  async function open(id, server) {
    storeSession(sessionFor(id));
    const [{ default: Page }, { SupabaseProvider }] = await Promise.all([load(), import('../contexts/SupabaseContext.jsx')]);
    render(<MemoryRouter initialEntries={[path]}><SupabaseProvider><Page /></SupabaseProvider></MemoryRouter>);
    await waitFor(() => expect(server.senders).toContain(id));
  }
  function switchTo(id, server) {
    storeSession(id && sessionFor(id));
    server.senders.length = 0;
    act(() => storageEvent());
  }
  const shows = (id) => document.body.innerHTML.includes(owned(id));

  it(`${name} drops the last account's data before the next account's arrives`, async () => {
    const server = accountServer(answer);
    await open('ana', server);
    await waitFor(() => expect(shows('ana')).toBe(true));
    server.hold('ben');
    switchTo('ben', server);
    await waitFor(() => expect(server.senders).toContain('ben'));
    expect(shows('ana')).toBe(false);
    await server.release('ben');
    await waitFor(() => expect(shows('ben')).toBe(true));
    expect(server.senders).not.toContain('ana');
  });

  it(`${name} ignores an answer for the last account that arrives after the switch`, async () => {
    const server = accountServer(answer);
    server.hold('ana');
    await open('ana', server);
    switchTo('ben', server);
    await waitFor(() => expect(shows('ben')).toBe(true));
    await server.release('ana');
    expect(shows('ana')).toBe(false);
    expect(shows('ben')).toBe(true);
  });

  it(`${name} drops the account's data on sign-out`, async () => {
    const server = accountServer(answer);
    await open('ana', server);
    await waitFor(() => expect(shows('ana')).toBe(true));
    switchTo(null, server);
    await waitFor(() => expect(shows('ana')).toBe(false));
    expect(server.senders).not.toContain('ana');
  });
}
