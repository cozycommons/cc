import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TestAccounts from './TestAccounts.jsx';
import { adminRequest } from './api.js';
import { commonsRequest } from '../components/commonsIdentity.js';

vi.mock('./api.js', () => ({ adminRequest: vi.fn() }));
vi.mock('../components/commonsIdentity.js', () => ({ commonsRequest: vi.fn() }));

afterEach(cleanup);

let accounts;
let pools;
let sent;

beforeEach(() => {
  accounts = [{
    id: 'acc-1', test_user_id: 'u-1', label: 'Agent', opens_everything: true, created_at: '2026-12-25T00:00:00Z', last_used_at: null,
    computers: [{ id: 'pc-1', name: 'Studio Mac', created_at: '2026-12-25T00:00:00Z', last_used_at: null }],
  }];
  pools = [];
  sent = [];
  adminRequest.mockReset();
  commonsRequest.mockReset();
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/test-accounts' && !options?.method) return { test_accounts: structuredClone(accounts), pools: structuredClone(pools) };
    sent.push([options.method, path, options.body]);
    if (options.method === 'PATCH') accounts.find(({ id }) => path.endsWith(id)).opens_everything = options.body.opens_everything;
    if (path === '/test-accounts/acc-1/keys/pc-1') accounts[0].computers = [];
    if (path === '/test-pools/pool-1') pools = [];
    if (path === '/test-accounts/acc-1/keys') return { agent_key: 'cct_made-by-hand', name: options.body.name };
    if (path.endsWith('/sign-in-link')) return { sign_in_url: 'https://sprout.example/#code=once', expires_in_seconds: 300 };
    return null;
  });
  commonsRequest.mockImplementation(async (path, options) => {
    if (path === '/fridge/library') return { items: [{ library_id: 'lib-1', label: 'sprout-catalog', app: 'sprout', kind: 'media', bytes: 1024, published_at: '2026-12-25T00:00:00Z' }] };
    if (!options) return { grants: [] };
    return { grants: options.body.library_ids.map((id) => ({ library_id: id, grantee_user_id: 'u-1', grantee_name: 'Agent' })) };
  });
});

const open = (onAccessLost = vi.fn()) => render(<MemoryRouter><TestAccounts onAccessLost={onAccessLost} /></MemoryRouter>);

it('opens everything with one switch and lists single files only when that is off', async () => {
  open();
  const card = await screen.findByRole('article', { name: 'Agent' });
  const everything = within(card).getByRole('switch', { name: 'All my Fridge files' });
  expect(everything).toBeChecked();
  expect(within(card).getAllByRole('switch')).toHaveLength(1);

  fireEvent.click(everything);
  expect(everything).not.toBeChecked();
  const sprout = await within(card).findByRole('switch', { name: 'Sprout' });
  expect(sent).toEqual([['PATCH', '/test-accounts/acc-1', { opens_everything: false }]]);
  fireEvent.click(sprout);
  expect(sprout).toBeChecked();
  await waitFor(() => expect(commonsRequest).toHaveBeenCalledWith('/fridge/grants', {
    method: 'PUT', body: { grantee_user_id: 'u-1', shared: true, library_ids: ['lib-1'] },
  }));
});

it('puts the switch back and says why when saving fails', async () => {
  open();
  const everything = await screen.findByRole('switch', { name: 'All my Fridge files' });
  adminRequest.mockRejectedValueOnce(new Error('Offline'));
  fireEvent.click(everything);
  expect(everything).not.toBeChecked();
  expect(await screen.findByText('Offline')).toBeInTheDocument();
  expect(everything).toBeChecked();
});

it('disconnects a computer and keeps secrets marked', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Disconnect Studio Mac' }));
  await waitFor(() => expect(screen.queryByText('Studio Mac')).not.toBeInTheDocument());
  fireEvent.click(screen.getByText('More'));
  fireEvent.click(screen.getByRole('button', { name: 'New key' }));
  expect(await screen.findByLabelText('Key')).toHaveValue('cct_made-by-hand');
  expect(screen.getByLabelText('Key')).toHaveAttribute('data-agent-secret');
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Get link' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Get link' }));
  expect(await screen.findByLabelText('Sign-in link')).toHaveAttribute('data-agent-secret');
});

it('gives a message to send an agent when there are no accounts yet', async () => {
  accounts = [];
  open();
  await screen.findByText('New test account');
  navigator.clipboard.writeText.mockRejectedValueOnce(new Error('Blocked'));
  fireEvent.click(screen.getByRole('button', { name: 'Copy message' }));
  expect(await screen.findByText(/cozy-tester\.py connect/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Kids tester' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  await waitFor(() => expect(sent).toEqual([['POST', '/test-accounts', { label: 'Kids tester' }]]));
});

it('saves quick taps in order so the last one wins', async () => {
  open();
  const everything = await screen.findByRole('switch', { name: 'All my Fridge files' });
  const waiting = [];
  adminRequest.mockImplementation((path, options) => new Promise((resolve) => { waiting.push({ body: options.body, resolve }); }));
  fireEvent.click(everything);
  fireEvent.click(everything);
  fireEvent.click(everything);
  expect(everything).not.toBeChecked();
  for (const [index, on] of [false, true, false].entries()) {
    await waitFor(() => expect(waiting).toHaveLength(index + 1));
    expect(waiting[index].body).toEqual({ opens_everything: on });
    waiting[index].resolve(null);
  }
  expect(everything).not.toBeChecked();
});

it('keeps one account’s failure visible when another is changed right after', async () => {
  accounts.push({ ...accounts[0], id: 'acc-2', test_user_id: 'u-2', label: 'Player', computers: [] });
  open();
  const [first, second] = await screen.findAllByRole('switch', { name: 'All my Fridge files' });
  const answer = adminRequest.getMockImplementation();
  adminRequest.mockImplementation((path, options) => (path === '/test-accounts/acc-1' ? Promise.reject(new Error('Offline')) : answer(path, options)));
  fireEvent.click(first);
  fireEvent.click(second);
  expect(await screen.findByText('Offline')).toBeInTheDocument();
  await waitFor(() => expect(sent.at(-1)[1]).toBe('/test-accounts/acc-2'));
  expect(first).toBeChecked();
  expect(screen.getByText('Offline')).toBeInTheDocument();
});

it('goes back to what was saved when two quick taps both fail', async () => {
  open();
  const everything = await screen.findByRole('switch', { name: 'All my Fridge files' });
  adminRequest.mockImplementation(async () => { throw new Error('Offline'); });
  fireEvent.click(everything);
  expect(screen.getByText('Saving…')).toBeInTheDocument();
  fireEvent.click(everything);
  await waitFor(() => expect(screen.queryByText('Saving…')).not.toBeInTheDocument());
  expect(everything).toBeChecked();
});

it('keeps a switch that is still saving when the list reloads', async () => {
  open();
  const everything = await screen.findByRole('switch', { name: 'All my Fridge files' });
  const answer = adminRequest.getMockImplementation();
  let save;
  adminRequest.mockImplementation((path, options) => (options?.method === 'PATCH'
    ? new Promise((resolve) => { save = () => resolve(answer(path, options)); }) : answer(path, options)));
  fireEvent.click(everything);
  fireEvent.click(screen.getByRole('button', { name: 'Disconnect Studio Mac' }));
  await waitFor(() => expect(screen.queryByText('Studio Mac')).not.toBeInTheDocument());
  expect(everything).not.toBeChecked();
  save();
  await waitFor(() => expect(screen.queryByText('Saving…')).not.toBeInTheDocument());
  expect(everything).not.toBeChecked();
});

it('lists connected agent pools and disconnects one in a single tap', async () => {
  pools = [{ id: 'pool-1', name: 'Ghost S1', opens_everything: true, created_at: '2026-12-25T00:00:00Z', last_used_at: null }];
  open();
  const card = await screen.findByRole('article', { name: 'Agent pools' });
  const disconnect = within(card).getByRole('button', { name: 'Disconnect Ghost S1 pool' });
  expect(disconnect).toHaveAttribute('data-agent-confirm', 'Disconnect Ghost S1 agent pool');
  fireEvent.click(disconnect);
  await waitFor(() => expect(screen.queryByRole('article', { name: 'Agent pools' })).not.toBeInTheDocument());
  expect(sent).toContainEqual(['DELETE', '/test-pools/pool-1', undefined]);
});
