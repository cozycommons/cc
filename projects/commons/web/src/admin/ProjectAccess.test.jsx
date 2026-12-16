import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { getPageAgent } from '@/components/ui/agent.js';
import ProjectAccess from './ProjectAccess.jsx';
import { adminRequest } from './api.js';

vi.mock('./api.js', () => ({ adminRequest: vi.fn() }));

const project = 'workshop';
const base = `/projects/${project}`;
const created_at = '2026-01-03T12:00:00Z';
const member = { user_id: 'm/1', display_name: 'Jules', email: 'jules@example.test', verified: true, is_admin: false, created_at, granted_by_label: 'Sam' };
const admin = { user_id: 'a1', display_name: 'Sam', email: 'sam@example.test', verified: true, is_admin: true, created_at };
const invite = { email: 'pending@example.test', created_at, invited_by_label: 'Sam' };
const account = { user_id: 'new', display_name: 'Casey', verified: true };
const unverified = { user_id: 'unverified', display_name: 'Ellis', verified: false };

let access;
let onAccessLost;
beforeEach(() => {
  access = {
    project, name: 'Cozy Workshop', url: 'https://workshop.example.test',
    members: [member, admin], invites: [invite], admins: [admin], env_emails: ['legacy@example.test'],
    history: [{ id: 1, action: 'claim_invite', target_label: 'Jules', actor_label: 'Sam', created_at }],
  };
  onAccessLost = vi.fn();
  adminRequest.mockReset();
  adminRequest.mockImplementation(readRoster);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function readRoster(path) {
  if (path === `${base}/access`) return access;
  if (path === '/users?offset=0') return { users: [member, admin], has_more: false };
  throw new Error(`Unexpected request ${path}`);
}

async function directoryLoaded() {
  await waitFor(() => expect(adminRequest).toHaveBeenCalledWith('/users?offset=0', expect.anything()));
}

function show(props = {}) {
  return render(<MemoryRouter><ProjectAccess project={project} peopleLink="?section=users" onAccessLost={onAccessLost} {...props} /></MemoryRouter>);
}

it('uses the project response for the title and copy link and shows access sources and history', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
  show();
  expect(await screen.findByRole('heading', { name: 'Cozy Workshop access' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Copy project link' }));
  expect(await screen.findByText('Project link copied.')).toBeInTheDocument();
  expect(writeText).toHaveBeenCalledWith(access.url);
  expect(screen.getByRole('link', { name: 'Manage Commons roles in People' })).toHaveAttribute('href', '/?section=users');
  expect(screen.getByText('legacy@example.test')).toBeInTheDocument();
  const history = screen.getByText('Recent access history').closest('details');
  expect(history.open).toBe(false);
  history.open = true;
  expect(within(history).getByText(/Invite claimed/)).toBeVisible();
});

it('creates an email invite then reloads the roster', async () => {
  const email = 'new@example.test';
  adminRequest.mockImplementation(async (path, options) => {
    if (path === `${base}/members` && options.method === 'POST') {
      access = { ...access, invites: [...access.invites, { email, created_at }] };
      return { kind: 'invite', project, email, role: 'member' };
    }
    return readRoster(path);
  });
  show();
  await screen.findByRole('heading', { name: 'Invited members' });
  const button = screen.getByRole('button', { name: 'Invite by email' });
  expect(button).toHaveAttribute('data-agent-confirm');
  fireEvent.change(screen.getByLabelText('Email address'), { target: { value: email } });
  fireEvent.click(button);
  expect(await screen.findByText(email)).toBeInTheDocument();
  expect(screen.getByLabelText('Email address')).toHaveValue('');
  expect(adminRequest).toHaveBeenCalledWith(`${base}/members`, { method: 'POST', body: { email } });
});

it('searches and retries the next account page, disabling unverified accounts', async () => {
  let pageAttempts = 0;
  adminRequest.mockImplementation(async (path, options) => {
    if (path === `${base}/access`) return access;
    if (path === '/users?offset=0') return { users: [], has_more: false };
    if (path === '/users?search=Casey%20%26%20Ellis&offset=0') return { users: [unverified], has_more: true };
    if (path === '/users?search=Casey%20%26%20Ellis&offset=50') {
      if (++pageAttempts === 1) throw new Error('Directory unavailable');
      return { users: [account], has_more: false };
    }
    if (path === `${base}/members` && options.method === 'POST') return { ...account, kind: 'member', project, role: 'member' };
    throw new Error(`Unexpected request ${path}`);
  });
  show();
  (await screen.findByText('Find a Commons account')).closest('details').open = true;
  fireEvent.change(screen.getByLabelText('Find by name or email'), { target: { value: 'Casey & Ellis' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search', exact: true }));
  expect(await screen.findByRole('button', { name: 'Grant access to Ellis' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Directory unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Grant access to Casey' }));
  expect(await screen.findByText('Access granted to Casey.')).toBeInTheDocument();
  expect(adminRequest).toHaveBeenCalledWith(`${base}/members`, { method: 'POST', body: { user_id: 'new' } });
  expect(screen.getByRole('button', { name: 'Grant access to Ellis' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
});

it('previews removal inline, guards the agent action, and restores focus on Escape', async () => {
  show();
  const trigger = await screen.findByRole('button', { name: 'Remove Jules' });
  fireEvent.click(trigger);
  const inline = within(trigger.closest('tr')).getByRole('region', { name: 'Confirm removal' });
  expect(inline).toHaveTextContent('They will lose access to Cozy Workshop.');
  const confirm = within(inline).getByRole('button', { name: 'Confirm removal' });
  expect(confirm).toHaveFocus();
  expect(confirm).toHaveAttribute('data-agent-confirm', expect.stringContaining('lose access'));
  const agent = getPageAgent();
  expect(agent.snapshot().some((entry) => entry.label === 'Confirm removal')).toBe(true);
  expect((await agent.act({ steps: [{ ref: 'Confirm removal', action: 'press' }] })).ok).toBe(false);
  expect(adminRequest.mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(false);
  fireEvent.keyDown(confirm, { key: 'Escape' });
  expect(trigger).toHaveFocus();

  fireEvent.click(screen.getByRole('button', { name: 'Remove Sam' }));
  expect(screen.getByRole('region', { name: 'Confirm removal' })).toHaveTextContent('keep access to Cozy Workshop through their Commons admin role');
});

it('revokes an encoded member ID and cancels an email invite through the project endpoints', async () => {
  show();
  const trigger = await screen.findByRole('button', { name: 'Remove Jules' });
  adminRequest.mockImplementation(async (path, options) => {
    if (path === `${base}/access`) return access;
    if (path === `${base}/members/m%2F1` && options.method === 'DELETE') {
      access = { ...access, members: [admin] };
      return { project, user_id: member.user_id, revoked: true };
    }
    if (path === `${base}/invites/cancel` && options.method === 'POST') {
      access = { ...access, invites: [] };
      return { project, email: invite.email, cancelled: true };
    }
    throw new Error(`Unexpected request ${path}`);
  });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm removal' }));
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Invited members' })).toHaveFocus());
  const cancel = screen.getByRole('button', { name: `Cancel invite for ${invite.email}` });
  await waitFor(() => expect(cancel).toBeEnabled());
  fireEvent.click(cancel);
  const confirm = screen.getByRole('button', { name: 'Confirm invite cancellation' });
  expect(confirm).toHaveAttribute('data-agent-confirm');
  fireEvent.click(confirm);
  expect(await screen.findByText('No pending email invites')).toBeInTheDocument();
  expect(adminRequest).toHaveBeenCalledWith(`${base}/members/m%2F1`, { method: 'DELETE' });
  expect(adminRequest).toHaveBeenCalledWith(`${base}/invites/cancel`, { method: 'POST', body: { email: invite.email } });
});

it('retries an initial load failure and reports a lost admin session', async () => {
  adminRequest.mockRejectedValueOnce(new Error('Project unavailable')).mockRejectedValueOnce(Object.assign(new Error('Sign in again'), { status: 401 }));
  show({ title: 'Workshop invitations', description: 'Manage workshop access.' });
  expect(await screen.findByRole('alert')).toHaveTextContent('Project unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Sign in again');
  expect(onAccessLost).toHaveBeenCalledWith(401);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('heading', { name: 'Invited members' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Workshop invitations' })).toBeInTheDocument();
  expect(screen.getByText('Manage workshop access.')).toBeInTheDocument();
});

it('keeps the confirmation open after a failed removal so it can be retried', async () => {
  access = { ...access, env_emails: [] };
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Jules' }));
  expect(screen.queryByRole('heading', { name: 'Legacy environment allowlist' })).not.toBeInTheDocument();
  const confirm = screen.getByRole('button', { name: 'Confirm removal' });
  await directoryLoaded();
  adminRequest.mockRejectedValueOnce(new Error('Could not remove access'));
  fireEvent.click(confirm);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not remove access');
  expect(confirm).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Remove Jules' })).toBeInTheDocument();
  fireEvent.click(within(confirm.closest('section')).getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('button', { name: 'Remove Jules' })).toHaveFocus();
});

it('refreshes a claimed invite into the active roster without announcing cancellation', async () => {
  show();
  const cancel = await screen.findByRole('button', { name: `Cancel invite for ${invite.email}` });
  const claimed = { ...member, user_id: 'claimed', display_name: 'Casey', email: invite.email, claimed_at: created_at };
  let finishRefresh;
  await directoryLoaded();
  adminRequest.mockResolvedValueOnce({ cancelled: false }).mockImplementationOnce(
    () => new Promise((resolve) => { finishRefresh = resolve; }),
  );
  fireEvent.click(cancel);
  const confirm = screen.getByRole('button', { name: 'Confirm invite cancellation' });
  fireEvent.click(confirm);
  await waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
  expect(cancel).toBeInTheDocument();
  expect(confirm).toBeInTheDocument();
  finishRefresh({ ...access, members: [...access.members, claimed], invites: [] });
  expect(await screen.findByText('This invite was already claimed or removed. Refreshed the roster — review active members before revoking access.')).toHaveAttribute('role', 'status');
  expect(screen.getByRole('row', { name: /Casey/ })).toBeInTheDocument();
  expect(confirm).not.toBeInTheDocument();
  expect(cancel).not.toBeInTheDocument();
});

it('refreshes an already removed membership without announcing a new removal', async () => {
  show();
  const remove = await screen.findByRole('button', { name: 'Remove Jules' });
  await directoryLoaded();
  adminRequest.mockResolvedValueOnce({ revoked: false }).mockResolvedValueOnce({ ...access, members: [admin] });
  fireEvent.click(remove);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm removal' }));
  expect(await screen.findByText('This membership was already removed. Refreshed the roster.')).toHaveAttribute('role', 'status');
  expect(remove).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Confirm removal' })).not.toBeInTheDocument();
  expect(adminRequest).toHaveBeenLastCalledWith(`${base}/access`, expect.any(Object));
});
