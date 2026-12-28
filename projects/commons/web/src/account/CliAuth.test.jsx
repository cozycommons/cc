import React from 'react';
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {getPageAgent} from '@/components/ui/agent';
import {commonsRequest} from '../components/commonsIdentity.js';
import CliAuth from './CliAuth.jsx';

vi.mock('../components/commonsIdentity.js', () => ({commonsRequest: vi.fn()}));
const item = {label: 'Studio', scopes: ['arcade:stage', 'perf:read'], id: 'abc', token_prefix: 'czc_ab12cd'};
beforeEach(() => {
  commonsRequest.mockReset().mockImplementation(async path => {
    if (path === '/cli/tokens') return {tokens: [item]};
    if (path === '/cli/auth/challenge?code=ABCD-EFGH') return {...item, status: 'pending'};
    return {status: path.endsWith('approve') ? 'approved' : 'denied'};
  });
});
afterEach(cleanup);

it.each(['Approve', 'Deny'])('requires an explicit %s action for the displayed code', async action => {
  render(<CliAuth code="ABCD-EFGH" />);
  const button = await screen.findByRole('button', {name: action});
  expect(screen.getByText('ABCD-EFGH')).toBeVisible();
  expect(screen.getByText('arcade:stage')).toBeVisible();
  expect(commonsRequest).toHaveBeenCalledTimes(2);
  const agent = getPageAgent();
  expect(JSON.stringify(await agent.snapshot())).toContain(action);
  expect(button).toHaveAttribute('data-agent-confirm');
  fireEvent.click(button);
  await screen.findByText(action === 'Approve' ? /Sign-in approved/ : /Sign-in denied/);
  expect(commonsRequest).toHaveBeenLastCalledWith('/cli/auth/' + action.toLowerCase(), {method: 'POST', body: {user_code: 'ABCD-EFGH'}});
  expect(screen.queryByRole('button', {name: action})).toBeNull();
});

it('shows only the prefix and confirms revocation', async () => {
  render(<CliAuth />);
  expect(await screen.findByText('czc_ab12cd…')).toBeVisible();
  fireEvent.click(screen.getByRole('button', {name: 'Revoke Studio'}));
  expect(commonsRequest).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', {name: 'Confirm revocation'}));
  expect(await screen.findByText('Revoked')).toBeVisible();
  expect(commonsRequest).toHaveBeenLastCalledWith('/cli/tokens/abc/revoke', {method: 'POST'});
});

it('keeps expired requests out of the approval flow', async () => {
  commonsRequest.mockRejectedValueOnce(new Error('Sign-in expired.'));
  render(<CliAuth code="ABCD-EFGH" />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Sign-in expired.');
  expect(screen.queryByRole('button', {name: 'Approve'})).toBeNull();
});
