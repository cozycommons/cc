import { createAgent } from '@ui-sdk/react/agent';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './App.tsx';

const user = '10000000-0000-4000-8000-000000000001';
const secret = `ccm_${'s'.repeat(43)}`;
let signedIn: boolean;
let failing: boolean;
let runs: object[];
let tokens: object[];
let calls: { path: string; method: string; account: string | null; body: unknown }[];
let confirmed: string[];
let host: HTMLElement;
let root: Root;

const run = (n: number) => ({
  run_id: String(n), date: '2026-11-24', map: `Map ${n}`, level: 37, class: 'Assassin', party: 2, exp: 1, seconds: 5400,
  exp_per_hour: 109994, mesos_per_hour: 5, net_per_hour: null,
});
const token = (label: string, revoked_at: string | null = null) =>
  ({ id: `id-${label}`, label, token_prefix: 'ccm_abcdefgh', created_at: '2026-11-01T00:00:00.000Z', revoked_at });

async function serve(input: string, init: RequestInit = {}) {
  const [path, method] = [String(input), init.method ?? 'GET'];
  calls.push({ path, method, account: new Headers(init.headers).get('X-Maple-Account'), body: init.body ? JSON.parse(String(init.body)) : null });
  if (path === '/api/maple/health') return Response.json({ user: signedIn ? user : null, role: signedIn ? 'member' : 'public' });
  if (failing) return new Response('{}', { status: 503 });
  if (path.startsWith('/api/maple/runs')) return Response.json({ runs });
  if (path === '/api/maple/summary') {
    return Response.json({ maps: runs.length ? [{ map: 'Best', runs: 1, total_seconds: 5400, best_exp_per_hour: 132000, avg_exp_per_hour: 99000 }] : [] });
  }
  if (path === '/api/maple/tokens' && method === 'GET') return Response.json({ tokens });
  if (method === 'POST' && !path.endsWith('/revoke')) return Response.json({ id: 'id-new', label: 'desktop', token: secret });
  return Response.json({});
}

const settle = () => act(async () => { for (let turns = 0; turns < 10; turns += 1) await Promise.resolve(); await new Promise((done) => { setTimeout(done, 0); }); });
async function open() {
  await act(async () => { root.render(<App />); });
  await settle();
}
const text = () => host.textContent ?? '';
const button = (name: string) => {
  const found = [...host.querySelectorAll('button')].find((each) => (each.getAttribute('aria-label') ?? each.textContent) === name);
  if (!found) throw new Error(`No button ${name} in ${text()}`);
  return found;
};
const press = async (name: string) => { await act(async () => button(name).click()); await settle(); };
const changes = () => calls.filter(({ method }) => method !== 'GET').map(({ path, method }) => `${method} ${path}`);

beforeEach(() => {
  [signedIn, failing, runs, tokens, calls, confirmed] = [true, false, Array.from({ length: 12 }, (_, n) => run(n)), [token('laptop')], [], []];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', serve);
  vi.stubGlobal('confirm', (message: string) => { confirmed.push(message); return confirmed.length > 1; });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test('a visitor is only asked to sign in', async () => {
  signedIn = false;
  await open();
  expect(host.querySelector('a[href="/_commons/login"]')?.textContent).toBe('Sign in');
  expect(calls.map(({ path }) => path)).toEqual(['/api/maple/health']);
});

test('shows rates, and more runs on request, for the account on screen', async () => {
  await open();
  expect(text()).toContain('Best132K99K1h 30m');
  expect(text()).toContain('Map 0Nov 2437110K–1h 30m');
  expect(text()).not.toContain('Map 11');
  await press('Show 2 more');
  expect(text()).toContain('Map 11');
  expect(calls.slice(1).every(({ account }) => account === user)).toBe(true);
});

test('a new token is shown once and never to an agent', async () => {
  [runs, tokens] = [[], []];
  await open();
  expect(text()).toContain('No runs yet');
  await press('Create token');
  expect(changes()).toEqual(['POST /api/maple/tokens']);
  expect(host.querySelector<HTMLInputElement>('.issued input')?.value).toBe(secret);
  const seen = JSON.stringify(createAgent().snapshot());
  expect(seen).toContain('Create token');
  expect(seen).not.toContain(secret);
});

test('replace, revoke and delete ask first', async () => {
  await open();
  await press('Delete laptop and its runs');
  expect([confirmed.length, changes()]).toEqual([1, []]);
  await press('Delete laptop and its runs');
  await press('Revoke token for laptop');
  await press('Replace token for laptop');
  expect(confirmed).toHaveLength(4);
  expect(changes()).toEqual(['DELETE /api/maple/tokens/id-laptop', 'POST /api/maple/tokens/id-laptop/revoke', 'POST /api/maple/tokens/id-laptop/rotate']);
});

test('a failed load says so and can be retried', async () => {
  failing = true;
  await open();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Try again');
  failing = false;
  await press('Retry');
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(text()).toContain('Recent runs');
});
