import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Users from './Users.jsx';
import { adminRequest } from './api.js';
vi.mock('./api.js', () => ({ adminRequest: vi.fn() }));
const member = { user_id: 'member-id', email: 'member@example.test', display_name: 'Taylor', role: 'member', verified: true };
let onAccessLost, onRoleChanged;
beforeEach(() => {
  onAccessLost = vi.fn(); onRoleChanged = vi.fn();
  adminRequest.mockReset();
  adminRequest.mockImplementation(async (path) => path === '/role-history' ? [] : { users: [member], has_more: false });
});
afterEach(cleanup);
function show() { render(<Users onAccessLost={onAccessLost} onRoleChanged={onRoleChanged} />); }
it('requires confirmation, can cancel, and sends the expected old role', async () => {
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Change role for member@example.test' }));
  expect(screen.getByRole('region', { name: 'Confirm role change' })).toHaveTextContent('Admins can change');
  expect(screen.getByRole('button', { name: 'Make admin' })).toHaveFocus();
  expect(adminRequest.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
  expect(screen.getByRole('button', { name: 'Make admin' })).toHaveAttribute('data-agent-confirm');
  fireEvent.keyDown(screen.getByRole('button', { name: 'Make admin' }), { key: 'Escape' });
  expect(screen.getByRole('button', { name: 'Change role for member@example.test' })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: 'Change role for member@example.test' }));
  fireEvent.click(screen.getByRole('button', { name: 'Make admin' }));
  await waitFor(() => expect(onRoleChanged).toHaveBeenCalledOnce());
  expect(adminRequest).toHaveBeenCalledWith('/users/member-id/role', { method: 'PUT', body: { role: 'admin', expected_role: 'member' } });
});
it('searches and pages using the server directory', async () => {
  adminRequest.mockImplementation(async (path) => path === '/role-history' ? [] : { users: [member], has_more: true });
  show();
  await screen.findByText('Taylor');
  fireEvent.change(screen.getByLabelText('Search people'), { target: { value: 'Taylor & Co' } });
  await waitFor(() => expect(adminRequest).toHaveBeenCalledWith('/users?search=Taylor%20%26%20Co&offset=0', expect.any(Object)));
  fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
  await waitFor(() => expect(adminRequest).toHaveBeenCalledWith('/users?search=Taylor%20%26%20Co&offset=50', expect.any(Object)));
  expect(adminRequest.mock.calls.filter(([path]) => path === '/role-history')).toHaveLength(1);
});
it('preserves a rejected edit and lets the admin refresh', async () => {
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Change role for member@example.test' }));
  adminRequest.mockRejectedValueOnce(Object.assign(new Error('Role changed. Refresh before trying again.'), { status: 409 }));
  fireEvent.click(screen.getByRole('button', { name: 'Make admin' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Role changed');
  expect(screen.getByRole('region', { name: 'Confirm role change' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Confirm role change' })).not.toBeInTheDocument());
});
it('denies unverified promotion and reports revoked access', async () => {
  adminRequest.mockImplementation(async (path) => path === '/role-history' ? [] : { users: [{ ...member, verified: false }], has_more: false });
  show();
  expect(await screen.findByRole('button', { name: 'Change role for member@example.test' })).toBeDisabled();
  adminRequest.mockRejectedValue(Object.assign(new Error('Access denied.'), { status: 403 }));
  fireEvent.change(screen.getByLabelText('Search people'), { target: { value: 'x' } });
  await waitFor(() => expect(onAccessLost).toHaveBeenCalledWith(403));
});
it('ignores an old search response after a new search', async () => {
  let resolveFirst;
  adminRequest.mockImplementation((path) => {
    if (path === '/role-history') return Promise.resolve([]);
    if (path === '/users?search=&offset=0') return new Promise((resolve) => { resolveFirst = resolve; });
    return Promise.resolve({ users: [], has_more: false });
  });
  show();
  fireEvent.change(screen.getByLabelText('Search people'), { target: { value: 'nobody' } });
  expect(await screen.findByText('Nobody found.')).toBeInTheDocument();
  resolveFirst({ users: [member], has_more: false });
  await waitFor(() => expect(screen.queryByText('Taylor')).not.toBeInTheDocument());
});

it('allows revoking an assigned admin whose account is no longer verified', async () => {
  adminRequest.mockImplementation(async (path) => path === '/role-history' ? [] : { users: [{ ...member, role: 'admin', verified: false }], has_more: false });
  show();
  expect(await screen.findByRole('button', { name: 'Change role for member@example.test' })).toBeEnabled();
});

it.each([true, false])('restores focus after cancel and save when the user remains on the page: %s', async (remains) => {
  show();
  const trigger = await screen.findByRole('button', { name: 'Change role for member@example.test' });
  fireEvent.click(trigger);
  const confirmation = screen.getByRole('region', { name: 'Confirm role change' });
  fireEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
  expect(trigger).toHaveFocus();

  let finishRefresh;
  adminRequest.mockResolvedValueOnce({}).mockImplementation((path) => {
    if (path === '/role-history') return Promise.resolve([]);
    return new Promise((resolve) => { finishRefresh = resolve; });
  });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('button', { name: 'Make admin' }));
  await waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
  const heading = screen.getByRole('heading', { name: 'People' });
  expect(heading).not.toHaveFocus();
  finishRefresh({ users: remains ? [{ ...member, role: 'admin' }] : [], has_more: false });
  if (remains) {
    await waitFor(() => expect(screen.getByRole('button', { name: 'Change role for member@example.test' })).toHaveFocus());
  } else {
    await screen.findByText('Nobody found.');
    await waitFor(() => expect(heading).toHaveFocus());
  }
});

it('starts with a short list', async () => {
  const users = Array.from({ length: 8 }, (_, index) => ({ ...member, user_id: `m${index}`, email: `m${index}@example.test` }));
  adminRequest.mockImplementation(async (path) => path === '/role-history' ? [] : { users, has_more: true });
  show();
  expect(await screen.findAllByRole('button', { name: /^Change role/ })).toHaveLength(6);
  expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
  expect(screen.getAllByRole('button', { name: /^Change role/ })).toHaveLength(8);
  expect(screen.getByRole('button', { name: 'Next' })).toBeInTheDocument();
});
