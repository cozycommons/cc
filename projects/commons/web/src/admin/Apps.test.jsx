import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
    if (path === '/users?offset=0') return { users: [owner, member] };
    throw new Error('Unexpected request');
  });
});
afterEach(cleanup);

it('shows public access, the app link, and the locked manifest owner', async () => {
  render(<Apps project="ping" onAccessLost={vi.fn()} />);
  expect(await screen.findByRole('link', { name: 'Open app ↗' })).toHaveAttribute('href', ping.url);
  expect(screen.getByText('Anyone signed in can use it.')).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: 'Role for Jason' })).toBeDisabled();
  expect(screen.getByRole('option', { name: 'Owner (manifest)' }).selected).toBe(true);
});

it('adds a member, changes their role, and removes their explicit assignment', async () => {
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/apps') return { apps: [ping] };
    if (path === '/users?offset=0') return { users: [owner, member] };
    if (path !== '/apps/ping/members/friend' || options.method !== 'PUT') throw new Error('Unexpected request');
    const { role } = options.body;
    return { name: ping.name, owner: ping.owner, members: role === 'none' ? ping.members : { ...ping.members, friend: role } };
  });
  render(<Apps project="ping" onAccessLost={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add Alex' }));

  const table = within(screen.getByRole('table'));
  const select = await table.findByLabelText('Role for Alex');
  expect(select).toHaveValue('member');
  fireEvent.change(select, { target: { value: 'contributor' } });
  expect(await screen.findByText('Saved Contributor for Alex.')).toBeInTheDocument();
  expect(select).toHaveValue('contributor');
  fireEvent.click(table.getByRole('button', { name: 'Remove Alex' }));
  expect(screen.getByText('Alex will keep standard Member access because Ping is public.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Confirm removal' })).toHaveAttribute('data-agent-confirm');
  fireEvent.keyDown(screen.getByRole('button', { name: 'Confirm removal' }), { key: 'Escape' });
  expect(table.getByRole('button', { name: 'Remove Alex' })).toHaveFocus();
  expect(select).toHaveValue('contributor');
  fireEvent.click(table.getByRole('button', { name: 'Remove Alex' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm removal' }));
  expect(await screen.findByText('Removed the explicit role for Alex.')).toBeInTheDocument();
  expect(table.queryByLabelText('Role for Alex')).not.toBeInTheDocument();
});

it('reports lost admin access', async () => {
  const onAccessLost = vi.fn();
  adminRequest.mockRejectedValueOnce(Object.assign(new Error('Access denied'), { status: 403 }));
  render(<Apps onAccessLost={onAccessLost} />);
  await vi.waitFor(() => expect(onAccessLost).toHaveBeenCalledWith(403));
});

it('lists apps and opens one', async () => {
  const onSelect = vi.fn();
  render(<Apps onSelect={onSelect} onAccessLost={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: /Ping/ }));
  expect(onSelect).toHaveBeenCalledWith('ping');
});
