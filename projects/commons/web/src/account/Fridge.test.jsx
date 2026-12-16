import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Fridge from './Fridge.jsx';

const mocked = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../components/commonsIdentity.js', () => ({
  commonsRequest: (...args) => mocked.request(...args),
}));

const ENROLLMENT = '0b6f9b0e-3c1a-4d2e-9f00-1234567890ab';
const laptop = { enrollment_id: ENROLLMENT, name: 'travel-laptop', platform: 'darwin', fingerprint: 'ab12-cd34-ef56-7890', state: 'pending' };
const desk = { node_id: 'n1', name: 'studio-pc', platform: 'windows', fingerprint: '1111-2222-3333-4444', has_drive: true,
  approved_at: '2026-12-01T12:00:00Z', last_seen_at: '2026-12-15T09:30:00Z' };

const SETTINGS = { auto_approve_tailnet: true, cache_ttl_hours: 168 };

function coded(code) {
  return Object.assign(new Error('nope'), { code });
}

beforeEach(() => { mocked.request.mockReset(); window.localStorage.clear(); });
afterEach(cleanup);

it('shows a deep-linked machine with its fingerprint before approving it', async () => {
  let nodes = [desk];
  mocked.request.mockImplementation(async (path, options) => {
    if (path === `/fridge/enrollments/${ENROLLMENT}`) return laptop;
    if (path === `/fridge/enrollments/${ENROLLMENT}/approve`) {
      nodes = [...nodes, { ...desk, node_id: 'n2', name: 'travel-laptop', platform: 'darwin', has_drive: false, last_seen_at: null }];
      return { state: 'approved' };
    }
    if (path === '/fridge/nodes') return { nodes };
    if (path === '/fridge/settings') return SETTINGS;
    throw new Error(`unexpected ${path} ${options?.method}`);
  });
  render(<Fridge search={`?enrollment=${ENROLLMENT}`} />);
  const card = (await screen.findByRole('button', { name: 'Approve travel-laptop' })).closest('li');
  expect(within(card).getByLabelText('Machine fingerprint')).toHaveTextContent('ab12-cd34-ef56-7890');
  expect(card).toHaveTextContent('macOS');
  expect(JSON.parse(window.localStorage.getItem('cozy-fridge-enrollments'))).toEqual([ENROLLMENT]);

  fireEvent.click(within(card).getByRole('button', { name: 'Approve travel-laptop' }));
  expect(await screen.findByText('Approved. The machine finishes setting up on its own.')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith(`/fridge/enrollments/${ENROLLMENT}/approve`, { method: 'POST', body: {} });
  expect(screen.queryByRole('button', { name: 'Approve travel-laptop' })).not.toBeInTheDocument();
  expect(await screen.findByText('Not seen yet', { exact: false })).toBeInTheDocument();
  expect(JSON.parse(window.localStorage.getItem('cozy-fridge-enrollments'))).toEqual([]);
});

it('explains an expired request and ignores a malformed one', async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/fridge/nodes') return { nodes: [] };
    if (path === '/fridge/settings') return SETTINGS;
    throw coded('expired');
  });
  render(<Fridge search={`?enrollment=${ENROLLMENT}`} />);
  expect(await screen.findByText('This request expired. Run fridge enroll on the machine again.')).toBeInTheDocument();
  expect(screen.getByText('No machines yet.')).toBeInTheDocument();
  cleanup();
  mocked.request.mockClear();
  render(<Fridge search="?enrollment=../../nodes" />);
  expect(await screen.findByText('No machines yet.')).toBeInTheDocument();
  expect(mocked.request.mock.calls.map(([path]) => path).sort()).toEqual(['/fridge/nodes', '/fridge/settings']);
});

it('shows the sign-in message and names unknown error codes', async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/fridge/nodes') throw new Error('Sign in to manage your account.');
    if (path === '/fridge/settings') return SETTINGS;
    throw coded('teapot');
  });
  render(<Fridge search={`?enrollment=${ENROLLMENT}`} />);
  expect(await screen.findByText('Sign in to manage your account.', { exact: false })).toBeInTheDocument();
  expect(await screen.findByText('Something went wrong (teapot). Try again.', { exact: false })).toBeInTheDocument();
});

it('lists machines and revokes one after confirming', async () => {
  mocked.request.mockImplementation(async (path) => (path === '/fridge/nodes' ? { nodes: [desk] } : path === '/fridge/settings' ? SETTINGS : null));
  render(<Fridge search="" />);
  const row = (await screen.findByText('studio-pc')).closest('li');
  expect(row).toHaveTextContent('Windows · Holds Drive');
  expect(row).toHaveTextContent('1111-2222-3333-4444');
  expect(row).toHaveTextContent('Last seen');
  fireEvent.click(within(row).getByRole('button', { name: 'Revoke' }));
  fireEvent.click(within(row).getByRole('button', { name: 'Revoke studio-pc' }));
  await waitFor(() => expect(screen.queryByText('studio-pc')).not.toBeInTheDocument());
  expect(mocked.request).toHaveBeenCalledWith('/fridge/nodes/n1/revoke', { method: 'POST', body: {} });
});

it('names the machine and witness that approved a node, as text', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const laptopNode = { ...desk, node_id: 'n2', name: 'travel-laptop', approved_by_node_id: 'n1', approval_witness: 'tailnet_owner' };
  const odd = { ...desk, node_id: 'n3', name: hostile, approved_by_node_id: 'gone', approval_witness: hostile };
  mocked.request.mockImplementation(async (path) => (path === '/fridge/nodes' ? { nodes: [desk, laptopNode, odd] } : SETTINGS));
  const { container } = render(<Fridge search="" />);
  const row = (await screen.findByText('travel-laptop')).closest('li');
  expect(row).toHaveTextContent('Approved by studio-pc via your tailnet login');
  expect(screen.getByText(`Approved by another of your machines via ${hostile}`)).toBeInTheDocument();
  expect(screen.getByText('studio-pc').closest('li')).not.toHaveTextContent('Approved by');
  expect(container.querySelector('img')).toBeNull();
});

it('turns tailnet auto-approve off and saves the cache TTL in days', async () => {
  let settings = { ...SETTINGS };
  mocked.request.mockImplementation(async (path, options) => {
    if (path === '/fridge/nodes') return { nodes: [] };
    if (path === '/fridge/settings' && options?.method === 'PUT') { settings = { ...options.body }; return settings; }
    if (path === '/fridge/settings') return settings;
    throw new Error(path);
  });
  render(<Fridge search="" />);
  const toggle = await screen.findByRole('checkbox', { name: /approve new machines on my own tailnet/ });
  expect(toggle).toBeChecked();
  fireEvent.click(toggle);
  expect(await screen.findByText('New machines need your approval here.')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith('/fridge/settings', { method: 'PUT', body: { auto_approve_tailnet: false, cache_ttl_hours: 168 } });
  expect(screen.getByRole('checkbox', { name: /approve new machines/ })).not.toBeChecked();

  const ttl = screen.getByLabelText('Keep opened files in the hot cache for (days)');
  expect(ttl).toHaveValue(7);
  fireEvent.change(ttl, { target: { value: '31' } });
  expect(screen.getByText('Choose between 1 hour and 30 days.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  fireEvent.change(ttl, { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Saved.')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenLastCalledWith('/fridge/settings', { method: 'PUT', body: { auto_approve_tailnet: false, cache_ttl_hours: 48 } });
});

it('defaults auto-approve on when the server omits the setting', async () => {
  mocked.request.mockImplementation(async (path) => (path === '/fridge/nodes' ? { nodes: [] } : {}));
  render(<Fridge search="" />);
  expect(await screen.findByRole('checkbox', { name: /approve new machines/ })).toBeChecked();
  expect(screen.getByLabelText('Keep opened files in the hot cache for (days)')).toHaveValue(7);
});
