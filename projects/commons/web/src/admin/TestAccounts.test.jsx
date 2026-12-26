import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TestAccounts from './TestAccounts.jsx';
import { adminRequest } from './api.js';
import { commonsRequest } from '../components/commonsIdentity.js';

vi.mock('./api.js', () => ({ adminRequest: vi.fn() }));
vi.mock('../components/commonsIdentity.js', () => ({ commonsRequest: vi.fn() }));

afterEach(cleanup);

beforeEach(() => {
  adminRequest.mockReset();
  commonsRequest.mockReset();
});

it('creates a test account, reveals key once, toggles read-only Fridge access, and mints a sign-in link', async () => {
  const accounts = [];
  const grants = [];
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/test-accounts' && !options?.method) return { test_accounts: [...accounts] };
    if (path === '/test-accounts' && options?.method === 'POST') {
      const created = {
        id: 'acc-1',
        test_user_id: 'u-tester-1',
        label: options.body.label,
        username: 'sprout-qa',
        created_at: '2026-12-25T00:00:00Z',
        last_used_at: null,
        has_active_key: true,
        key_prefix: 'cct_abcdef12',
        shared_library_count: 0,
      };
      accounts.push(created);
      return { test_account: created, agent_key: 'cct_abcdef1234567890secret' };
    }
    if (path === '/test-accounts/acc-1/sign-in-link' && options?.method === 'POST') {
      return {
        sign_in_url: 'https://sprout.cozycommons.dev/_commons/tester-login#code=one-time-code',
        expires_in_seconds: 300,
        target_host: 'sprout.cozycommons.dev',
      };
    }
    throw new Error(`Unexpected adminRequest: ${path}`);
  });
  commonsRequest.mockImplementation(async (path, options) => {
    if (path === '/fridge/library') {
      return {
        items: [
          { library_id: 'lib-sprout', label: 'sprout-catalog', app: 'sprout', kind: 'media', bytes: 1024, published_at: '2026-12-25T00:00:00Z' },
        ],
      };
    }
    if (path === '/fridge/grants' && !options) return { grants: [...grants] };
    if (path === '/fridge/grants' && options?.method === 'PUT') {
      if (options.body.shared) {
        grants.push({ library_id: 'lib-sprout', grantee_user_id: 'u-tester-1', grantee_name: 'Sprout QA', expires_at: null });
      } else {
        grants.length = 0;
      }
      return { grants: [...grants] };
    }
    throw new Error(`Unexpected commonsRequest: ${path}`);
  });

  render(<MemoryRouter><TestAccounts onAccessLost={vi.fn()} /></MemoryRouter>);
  expect(await screen.findByText(/No test accounts yet/)).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('New test account name'), { target: { value: 'Sprout QA' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create test account' }));

  expect(await screen.findByLabelText('Agent key')).toHaveValue('cct_abcdef1234567890secret');
  expect(screen.getByLabelText('Agent key')).toHaveAttribute('data-agent-secret');

  // Toggle read-only access for Sprout.
  const sproutSwitch = await screen.findByRole('switch', { name: 'Sprout' });
  fireEvent.click(sproutSwitch);
  await waitFor(() => expect(commonsRequest).toHaveBeenCalledWith('/fridge/grants', {
    method: 'PUT',
    body: { grantee_user_id: 'u-tester-1', shared: true, library_ids: ['lib-sprout'] },
  }));

  // Mint one-time sign-in link.
  fireEvent.click(screen.getByRole('button', { name: 'Get one-time sign-in link' }));
  expect(await screen.findByLabelText('One-time sign-in link')).toHaveValue(
    'https://sprout.cozycommons.dev/_commons/tester-login#code=one-time-code',
  );
  expect(screen.getByLabelText('One-time sign-in link')).toHaveAttribute('data-agent-secret');
});
