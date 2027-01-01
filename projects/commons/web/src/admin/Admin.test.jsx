import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Admin from './Admin.jsx';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { adminRequest } from './api.js';
import { registerPageAgent } from '@/components/ui';
vi.mock('@/components/ui', async (importOriginal) => ({ ...await importOriginal(), registerPageAgent: vi.fn() }));
vi.mock('./api.js', () => ({ adminRequest: vi.fn() }));
vi.mock('./Chart.jsx', () => ({ default: ({ result }) => <div>{JSON.stringify(result.rows)}</div> }));
vi.mock('../supabase.js', () => ({ getClient: () => ({ auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }), signInWithOAuth: vi.fn() } }) }));
afterEach(cleanup);
beforeEach(() => {
  adminRequest.mockReset();
  registerPageAgent.mockReset();
  adminRequest.mockImplementation(async (path) => {
    if (path === '/session') return { id: 'admin' };
    if (path === '/apps') return { apps: [] };
    if (path === '/role-history') return [];
    if (path.startsWith('/users?')) return { users: [], has_more: false };
    if (path === '/queries') return [];
    if (path === '/catalog') return { views: [] };
    if (path === '/query') return { columns: ['events'], rows: [{ events: 42 }], truncated: false };
  });
});
it('shows sign-in for anonymous access and denies ordinary accounts', async () => {
  adminRequest.mockRejectedValue(Object.assign(new Error('Sign in to continue.'), { status: 401 }));
  render(<MemoryRouter><Admin /></MemoryRouter>);
  expect(await screen.findByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Cozy Commons home' })).toHaveAttribute('href', '/');
  expect(screen.getByRole('link', { name: 'Admin' })).toHaveAttribute('href', '/admin');
});
it('runs a draft without saving and clears results when filters change', async () => {
  render(<MemoryRouter initialEntries={['/admin?section=analytics&view=queries']}><Admin /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'New query' }));
  fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  expect(await screen.findByText('[{"events":42}]')).toBeInTheDocument();
  expect(adminRequest.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
  fireEvent.change(screen.getByLabelText('App'), { target: { value: 'dice' } });
  await waitFor(() => expect(screen.queryByText('[{"events":42}]')).not.toBeInTheDocument());
});
it('saves named SQL and visualization settings', async () => {
  render(<MemoryRouter initialEntries={['/admin?section=analytics&view=queries']}><Admin /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'New query' }));
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'My chart' } });
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/queries' && options?.method === 'POST') return { id: 'saved', ...options.body };
    if (path === '/queries') return [];
    if (path === '/catalog') return { views: [] };
    return {};
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(adminRequest).toHaveBeenCalledWith('/queries', expect.objectContaining({ method: 'POST', body: expect.objectContaining({ title: 'My chart', visualization: expect.objectContaining({ type: 'table' }) }) })));
});

it('saves the shared view selector value', async () => {
  render(<MemoryRouter initialEntries={['/admin?section=analytics&view=queries']}><Admin /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'New query' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Bar' }));
  expect(screen.getByRole('radio', { name: 'Bar' })).toBeChecked();
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Counts' } });
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/queries' && options?.method === 'POST') return { id: 'saved', ...options.body };
    if (path === '/queries') return [];
    if (path === '/catalog') return { views: [] };
    return {};
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(adminRequest).toHaveBeenCalledWith('/queries', expect.objectContaining({ body: expect.objectContaining({ visualization: expect.objectContaining({ type: 'bar' }) }) })));
});

it('keeps existing chart data visible while refreshing', async () => {
  const query = { id: 'one', title: 'Users', sql: 'SELECT 1', revision: 1, visualization: { type: 'table' } };
  let finishRefresh;
  let runs = 0;
  adminRequest.mockImplementation(async (path) => {
    if (path === '/session') return { id: 'admin' };
    if (path === '/queries') return [query];
    if (path === '/catalog') return { views: [] };
    if (path.endsWith('/run')) {
      runs++;
      if (runs === 1) return { rows: [{ users: 12 }] };
      return new Promise((resolve) => { finishRefresh = resolve; });
    }
  });
  render(<MemoryRouter initialEntries={['/admin?section=analytics&view=queries']}><Admin /></MemoryRouter>);
  expect(await screen.findByText('[{"users":12}]')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByText('Refreshing…')).toBeInTheDocument();
  expect(screen.getByText('[{"users":12}]')).toBeInTheDocument();
  finishRefresh({ rows: [{ users: 13 }] });
  expect(await screen.findByText('[{"users":13}]')).toBeInTheDocument();
});

const ping = { name: 'ping', url: 'https://ping.example.test', visibility: 'public', status: 'running', members: {}, accounts: {} };
const everything = async (path, options) => {
  if (path === '/session') return { id: 'admin' };
  if (path === '/projects/chat/access') return { project: 'chat', name: 'Cozy Chat', url: 'https://chat.example.test', members: [], admins: [], invites: [], env_emails: [], history: [] };
  if (path === '/apps') return { apps: [ping] };
  if (path.startsWith('/users?')) return { users: [], has_more: false };
  if (path === '/role-history' || path === '/queries') return [];
  if (path === '/catalog') return { views: [] };
  if (path === '/test-accounts') return { test_accounts: [] };
  if (path === '/factory') return { grants: [], requests: [], operations: { people_search: { path: '/users', query: [] } } };
  if (path.startsWith('/cloudflare-usage')) return { configured: false, plan: 'free', status: 'unconfigured', metrics: [] };
  if (path === '/query') return report(options.body.sql);
};

it('shows people, apps and agents together and opens each one', async () => {
  adminRequest.mockImplementation(everything);
  render(<MemoryRouter initialEntries={['/admin']}><Admin /></MemoryRouter>);
  expect(await screen.findByRole('heading', { name: 'People' })).toBeVisible();
  for (const [row, landmark] of [
    [/^Ping/, () => screen.findByRole('searchbox', { name: 'Add by name or email' })],
    [/^Cozy Chat Invite|^Cozy Chat/, () => screen.findByRole('textbox', { name: 'Email' })],
    [/^Test accounts/, () => screen.findByRole('button', { name: 'Copy message' })],
    [/^Factory/, () => screen.findByLabelText('Connection ID')],
  ]) {
    fireEvent.click(await within(screen.getByRole('main')).findByRole('link', { name: row }));
    expect(await landmark()).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'People' })).not.toBeInTheDocument();
    fireEvent.click(document.querySelector('.admin-back-link'));
    expect(screen.getByRole('heading', { name: 'People' })).toBeVisible();
  }
});

it.each([
  ['users', () => screen.findByRole('heading', { name: 'People' })],
  ['projects', () => screen.findByRole('heading', { name: 'Apps' })],
  ['projects&project=chat', () => screen.findByRole('textbox', { name: 'Email' })],
  ['projects&project=ping', () => screen.findByRole('heading', { name: 'Ping' })],
  ['testers', () => screen.findByRole('button', { name: 'Copy message' })],
  ['factory', () => screen.findByLabelText('Connection ID')],
])('keeps the older link %s working', async (section, landmark) => {
  adminRequest.mockImplementation(everything);
  render(<MemoryRouter initialEntries={[`/admin?section=${section}`]}><Admin /></MemoryRouter>);
  expect(await landmark()).toBeVisible();
});

it('returns to the app with the browser Back button', async () => {
  function Back() {
    const navigate = useNavigate();
    return <button onClick={() => navigate(-1)}>Browser Back</button>;
  }
  adminRequest.mockImplementation(everything);
  render(<MemoryRouter initialEntries={['/admin?section=projects&project=chat']}><Admin /><Back /></MemoryRouter>);
  expect(await screen.findByRole('textbox', { name: 'Email' })).toBeInTheDocument();
  expect(adminRequest).not.toHaveBeenCalledWith('/queries', expect.anything());
  fireEvent.click(document.querySelector('.admin-back-link'));
  expect(await screen.findByRole('heading', { name: 'People' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Browser Back' }));
  expect(await screen.findByRole('textbox', { name: 'Email' })).toBeInTheDocument();
});

it('keeps Access available after a failed Analytics load', async () => {
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/queries') throw Object.assign(new Error('Analytics unavailable'), { status: 503 });
    return everything(path, options);
  });
  render(<MemoryRouter initialEntries={['/admin?section=analytics&view=queries']}><Admin /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Analytics unavailable');
  expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('link', { name: 'Usage' }));
  fireEvent.click(await screen.findByRole('link', { name: 'Access' }));
  expect(await screen.findByRole('heading', { name: 'Apps' })).toBeInTheDocument();
});

it('retries a failed saved query independently', async () => {
  const query = { id: 'one', title: 'Users', sql: 'SELECT 1', revision: 1, visualization: { type: 'table' } };
  let runs = 0;
  adminRequest.mockImplementation(async (path) => {
    if (path === '/session') return { id: 'admin' };
    if (path === '/queries') return [query];
    if (path === '/catalog') return { views: [] };
    if (path.endsWith('/run')) {
      if (++runs === 1) throw new Error('Try again');
      return { rows: [{ users: 12 }] };
    }
  });
  render(<MemoryRouter initialEntries={['/admin?section=analytics&view=queries']}><Admin /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Try again');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('[{"users":12}]')).toBeInTheDocument();
});

it('clears Analytics and unregisters the page agent when a chart refresh is forbidden', async () => {
  const unregister = vi.fn();
  registerPageAgent.mockReturnValue(unregister);
  const query = { id: 'one', title: 'Users', sql: 'SELECT 1', revision: 1, visualization: { type: 'table' } };
  let runs = 0;
  adminRequest.mockImplementation(async (path) => {
    if (path === '/session') return { id: 'admin' };
    if (path === '/queries') return [query];
    if (path === '/catalog') return { views: [] };
    if (path === '/queries/one/run') {
      if (++runs === 1) return { rows: [{ users: 12 }] };
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
  });
  render(<MemoryRouter initialEntries={['/admin?section=analytics&view=queries']}><Admin /></MemoryRouter>);
  expect(await screen.findByText('[{"users":12}]')).toBeInTheDocument();
  expect(registerPageAgent).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByText('Access denied')).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'Analytics' })).not.toBeInTheDocument();
  expect(screen.queryByRole('navigation', { name: 'Admin sections' })).not.toBeInTheDocument();
  expect(screen.queryByText('[{"users":12}]')).not.toBeInTheDocument();
  await waitFor(() => expect(unregister).toHaveBeenCalledOnce());
});

it('switches to signed out when the catalog fails after a local queries error', async () => {
  let rejectCatalog;
  adminRequest.mockImplementation(async (path) => {
    if (path === '/session') return { id: 'admin' };
    if (path === '/queries') throw new Error('Queries unavailable');
    if (path === '/catalog') return new Promise((resolve, reject) => { rejectCatalog = reject; });
  });
  render(<MemoryRouter initialEntries={['/admin?section=analytics&view=queries']}><Admin /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Queries unavailable');
  rejectCatalog(Object.assign(new Error('Session expired'), { status: 401 }));
  expect(await screen.findByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
});

it('retries a non-auth draft run failure and propagates access loss on retry', async () => {
  let runs = 0;
  adminRequest.mockImplementation(async (path) => {
    if (path === '/session') return { id: 'admin' };
    if (path === '/queries') return [];
    if (path === '/catalog') return { views: [] };
    if (path === '/query') {
      if (++runs === 1) throw Object.assign(new Error('Invalid query'), { status: 400 });
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
  });
  render(<MemoryRouter initialEntries={['/admin?section=analytics&view=queries']}><Admin /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'New query' }));
  fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Invalid query');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Access denied')).toBeInTheDocument();
});

const report = (sql) => ({
  rows: sql.includes('UNION ALL') ? [{ project: 'all', people: 4, visits: 120 }, { project: 'arcade', people: 4, visits: 90 }, { project: 'dice', people: 1, visits: 30 }, { project: 'agents', people: 0, visits: 17 }]
    : sql.includes('generate_series') ? [{ day: '2026-12-24', visits: 70 }, { day: '2026-12-25', visits: 50 }]
      : sql.includes("actor = 'agent'") ? [{ id: 'u1', surface: 'mcp', name: 'Taylor', calls: 12, last_at: new Date().toISOString() }, { id: 't1', surface: 'http', name: 'Arcade QA', calls: 1, last_at: new Date().toISOString() }]
      : sql.includes('route_users') ? [{ id: 'u1', name: 'Taylor', days: 3, last_at: new Date().toISOString() }] : [],
});

it('shows one report failing without the others, and retries it', async () => {
  let failed = false;
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/session') return { id: 'admin' };
    if (path.startsWith('/cloudflare-usage')) return { configured: false, plan: 'free', status: 'unconfigured', metrics: [] };
    if (options.body.sql.includes('route_users') && !failed) { failed = true; throw new Error('Query timed out.'); }
    return report(options.body.sql);
  });
  render(<MemoryRouter initialEntries={['/admin?section=analytics']}><Admin /></MemoryRouter>);
  expect(await screen.findByText('90 visits · 4 people')).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'Errors' })).not.toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent('Query timed out.');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Taylor')).toBeInTheDocument();
  const before = adminRequest.mock.calls.length;
  fireEvent.click(screen.getByRole('radio', { name: '7 days' }));
  await waitFor(() => expect(adminRequest.mock.calls.length).toBe(before + 6));
  const { start_at: start, end_at: end } = adminRequest.mock.calls.at(-1)[1].body;
  expect(new Date(end) - new Date(start)).toBe(7 * 86400000);
});

it('counts agents apart from people', async () => {
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/session') return { id: 'admin' };
    if (path.startsWith('/cloudflare-usage')) return { configured: false, plan: 'free', status: 'unconfigured', metrics: [] };
    return report(options.body.sql);
  });
  render(<MemoryRouter initialEntries={['/admin?section=analytics']}><Admin /></MemoryRouter>);
  expect((await screen.findByText('Agent visits')).nextSibling).toHaveTextContent('17');
  const agents = within(await screen.findByRole('region', { name: 'Agents' }));
  expect(agents.getByText('Taylor’s agent').nextSibling).toHaveTextContent('12 calls');
  expect(agents.getByText('Arcade QA').nextSibling).toHaveTextContent('1 call ·');
  expect(within(screen.getByRole('region', { name: 'Apps' })).queryByText('agents')).not.toBeInTheDocument();
});

it('shows how fast an app opens and what broke in it', async () => {
  const last_at = new Date().toISOString();
  const load = (load_ms, times) => ({ project: 'dice', event_name: 'dice.page_loaded', path: '/dice', metadata: { load_ms }, times, last_at });
  adminRequest.mockImplementation(async (path, options) => (options?.body?.sql?.includes('page_error') ? { rows: [load(800, 1), load(1200, 3), load(9000, 1), { ...load(900, 1), project: 'chefs' },
    { project: 'chefs', event_name: 'chefs.page_error', path: '/chefs/fish', metadata: { error: 'TypeError: x is undefined', where: '/assets/FishApp-D4bqJAoE.js:1:204' }, times: 2, last_at }] }
    : options?.body?.sql?.includes('UNION ALL') ? { rows: [...report(options.body.sql).rows, { project: 'chefs', people: 0, visits: 5 }] } : everything(path, options)));
  render(<MemoryRouter initialEntries={['/admin?section=analytics']}><Admin /></MemoryRouter>);
  expect(await screen.findByText('30 visits · 1 person · opens in 1.2 s')).toBeInTheDocument();
  expect(screen.getByText('90 visits · 4 people')).toBeInTheDocument();
  expect(screen.getByText('5 visits · opens in 0.9 s')).toBeInTheDocument();
  const problems = within(screen.getByRole('region', { name: 'Page problems' }));
  expect(problems.getAllByRole('listitem')).toHaveLength(1);
  expect(problems.getByText('TypeError: x is undefined').nextSibling).toHaveTextContent('Chefs /chefs/fish · 2 times · just now');
  expect(problems.getByText('/assets/FishApp-D4bqJAoE.js:1:204')).toBeInTheDocument();
});

const touch = (target, type, clientX, clientY = 300) => {
  const event = new MouseEvent(type, { bubbles: true, clientX, clientY });
  Object.assign(event, { pointerId: 1 });
  Object.defineProperty(event, 'pointerType', { value: 'touch' });
  fireEvent(target, event);
};
const swipe = (target, from, to, down = 0) => {
  touch(target, 'pointerdown', from);
  touch(target, 'pointermove', (from + to) / 2, 300 + down);
  touch(target, 'pointermove', to, 300 + down);
  touch(target, 'pointerup', to, 300 + down);
};

it('swipes between tabs, but not while scrolling, at the ends, from the screen edge or in a field', async () => {
  window.scrollTo = vi.fn();
  adminRequest.mockImplementation(everything);
  render(<MemoryRouter><Admin /></MemoryRouter>);
  const heading = await screen.findByRole('heading', { name: 'People' });
  const open = () => screen.getByRole('navigation', { name: 'Admin sections' }).querySelector('[aria-current]').textContent;
  swipe(heading, 300, 900);
  expect(open()).toBe('Access');
  swipe(heading, 900, 300, 700);
  expect(open()).toBe('Access');
  swipe(heading, 1020, 300);
  expect(open()).toBe('Access');
  swipe(await screen.findByRole('searchbox', { name: 'Search people' }), 900, 300);
  expect(open()).toBe('Access');
  swipe(heading, 900, 300);
  expect(open()).toBe('Usage');
  swipe(await screen.findByText('90 visits · 4 people'), 300, 900);
  expect(open()).toBe('Access');
});
