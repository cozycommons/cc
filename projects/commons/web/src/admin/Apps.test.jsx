import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Apps from './Apps.jsx';
import { adminRequest } from './api.js';

vi.mock('./api.js', () => ({ adminRequest: vi.fn() }));

const owner = { user_id: 'pinned', display_name: 'Jason', email: 'jason@example.test' };
const member = { user_id: 'friend', display_name: 'Alex', verified: true, email: 'alex@example.test' };
const ping = {
  name: 'ping', url: 'https://ping.cozycommons.dev', visibility: 'public', status: 'running',
  owner: owner.user_id, members: { [owner.user_id]: 'owner' }, accounts: { [owner.user_id]: owner },
};

beforeEach(() => {
  adminRequest.mockReset();
  adminRequest.mockImplementation(async (path) => {
    if (path === '/apps') return { apps: [ping] };
    if (path === '/users?search=al&offset=0') return { users: [owner, member], has_more: false };
    throw new Error('Unexpected request');
  });
});
afterEach(cleanup);

it('shows who can use the app, its link, and the locked owner', async () => {
  render(<Apps project="ping" onAccessLost={vi.fn()} />);
  expect(await screen.findByRole('link', { name: 'Open ↗' })).toHaveAttribute('href', ping.url);
  expect(screen.getByText('Anyone signed in')).toBeInTheDocument();
  expect(screen.getByText('Owner')).toBeInTheDocument();
  expect(screen.queryByRole('combobox', { name: 'Role for Jason' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Remove Jason' })).not.toBeInTheDocument();
});

it('adds a member, changes their role, and removes their explicit assignment', async () => {
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/apps') return { apps: [ping] };
    if (path === '/users?search=al&offset=0') return { users: [owner, member], has_more: false };
    if (path !== '/apps/ping/members/friend' || options.method !== 'PUT') throw new Error('Unexpected request');
    const { role } = options.body;
    return { name: ping.name, owner: ping.owner, members: role === 'none' ? ping.members : { ...ping.members, friend: role } };
  });
  render(<Apps project="ping" onAccessLost={vi.fn()} />);
  const search = await screen.findByRole('searchbox', { name: 'Add by name or email' });
  expect(adminRequest).toHaveBeenCalledOnce();
  fireEvent.change(search, { target: { value: 'al' } });
  const add = await screen.findByRole('button', { name: 'Add Alex' });
  expect(add).toHaveAttribute('data-agent-confirm');
  expect(screen.queryByRole('button', { name: 'Add Jason' })).not.toBeInTheDocument();
  fireEvent.click(add);

  const table = within(screen.getByRole('list', { name: 'People' }));
  const select = await table.findByLabelText('Role for Alex');
  expect(select).toHaveValue('member');
  fireEvent.change(select, { target: { value: 'contributor' } });
  expect(await screen.findByText('Alex is now Contributor.')).toBeInTheDocument();
  expect(select).toHaveValue('contributor');
  fireEvent.click(table.getByRole('button', { name: 'Remove Alex' }));
  expect(screen.getByText('Alex can still use Ping. Anyone signed in can.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Remove' })).toHaveAttribute('data-agent-confirm');
  fireEvent.keyDown(screen.getByRole('button', { name: 'Remove' }), { key: 'Escape' });
  expect(table.getByRole('button', { name: 'Remove Alex' })).toHaveFocus();
  expect(select).toHaveValue('contributor');
  fireEvent.click(table.getByRole('button', { name: 'Remove Alex' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  expect(await screen.findByText('Removed Alex.')).toBeInTheDocument();
  expect(table.queryByLabelText('Role for Alex')).not.toBeInTheDocument();
});

it('reports lost admin access', async () => {
  const onAccessLost = vi.fn();
  adminRequest.mockRejectedValueOnce(Object.assign(new Error('Access denied'), { status: 403 }));
  render(<Apps onAccessLost={onAccessLost} />);
  await vi.waitFor(() => expect(onAccessLost).toHaveBeenCalledWith(403));
});

it('lists apps with a link to each', async () => {
  render(<MemoryRouter><Apps linkTo={(slug) => `/admin?project=${slug}`} onAccessLost={vi.fn()} /></MemoryRouter>);
  expect(await screen.findByRole('link', { name: /Ping/ })).toHaveAttribute('href', '/admin?project=ping');
});

it('pages through a search, retries a failed page and blocks unverified accounts', async () => {
  let tries = 0;
  adminRequest.mockImplementation(async (path) => {
    if (path === '/apps') return { apps: [ping] };
    if (path === '/users?search=Casey%20%26%20Ellis&offset=0') return { users: [{ user_id: 'e', display_name: 'Ellis', verified: false }], has_more: true };
    if (++tries === 1) throw new Error('Directory unavailable');
    return { users: [{ user_id: 'c', display_name: 'Casey', verified: true }], has_more: false };
  });
  render(<Apps project="ping" onAccessLost={vi.fn()} />);
  fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'Casey & Ellis' } });
  expect(await screen.findByRole('button', { name: 'Add Ellis' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Directory unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('button', { name: 'Add Casey' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Add Ellis' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
});
