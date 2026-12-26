import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

describe('a request from an agent', () => {
  const ASK = { device: 'mac-mini', code: 'AB12-CD34', accounts: ['Battlefront 1', 'Battlefront 2'], share: ['openbf', 'nothing-here'], state: 'pending' };
  const MADE = ASK.accounts.map((label, i) => ({
    id: `acc-${i}`, test_user_id: `u-${i}`, label, last_used_at: null, has_active_key: true, key_prefix: 'cct_abcdef12',
  }));
  const LIBRARY = [
    { library_id: 'maps', label: 'openbf-webpaks-v2', app: 'arcade', kind: 'files', bytes: 2048, published_at: '2026-12-25T00:00:00Z' },
    { library_id: 'maps-old', label: 'openbf-webpaks-v1', app: 'arcade', kind: 'files', bytes: 2048, published_at: '2026-12-01T00:00:00Z' },
    { library_id: 'halo', label: 'halo-ce-v1', app: 'arcade', kind: 'files', bytes: 2048, published_at: '2026-12-01T00:00:00Z' },
    { library_id: 'monsters', label: 'pokemon-gen1-v1', app: 'arcade', kind: 'files', bytes: 2048, published_at: '2026-12-01T00:00:00Z' },
  ];
  const SHARED = MADE.map((account) => ({ grantee_user_id: account.test_user_id, shared: true, library_ids: ['maps'] }));
  const open = () => render(<MemoryRouter initialEntries={['/admin?section=testers&ask=ask-1']}><TestAccounts onAccessLost={vi.fn()} /></MemoryRouter>);
  const puts = () => commonsRequest.mock.calls.filter(([, options]) => options?.method === 'PUT').map(([, options]) => options.body);
  const approve = () => screen.findByRole('button', { name: 'Approve' });
  let ask;
  let approved;
  let sharing;
  let library;

  beforeEach(() => {
    ask = ASK;
    approved = 0;
    sharing = async () => ({ grants: [] });
    library = async () => ({ items: LIBRARY });
    adminRequest.mockImplementation(async (path, options) => {
      if (path === '/test-accounts') return { test_accounts: approved ? MADE : [] };
      if (path === '/test-accounts/asks/ask-1') return ask;
      if (path === '/test-accounts/asks/ask-1/approve' && options.method === 'POST') { approved += 1; return { test_accounts: MADE }; }
      if (path === '/test-accounts/asks/ask-1/refuse' && options.method === 'POST') return null;
      throw new Error(`Unexpected adminRequest: ${path}`);
    });
    commonsRequest.mockImplementation(async (path, options) => {
      if (path === '/fridge/library') return library();
      if (options?.method === 'PUT') return sharing();
      return { grants: [] };
    });
  });

  it('is approved with one press, which also shares only what was asked for', async () => {
    open();
    expect(await screen.findByText('An agent asks for 2 test accounts')).toBeInTheDocument();
    expect(screen.getByText('AB12-CD34')).toBeInTheDocument();
    expect(await screen.findByText(/Star Wars Battlefront/, { selector: '.admin-tester-ask strong' })).toBeInTheDocument();
    expect(screen.getByText('Not in your Fridge, so not shared: nothing-here')).toBeInTheDocument();
    fireEvent.click(await approve());
    expect(await screen.findByText(/The agent picks up its keys/)).toBeInTheDocument();
    expect(approved).toBe(1);
    expect(puts()).toEqual(SHARED);
    expect(screen.queryByRole('button', { name: /Approve|Share again/ })).toBeNull();
  });

  it('tries the sharing again when that failed, also after the page was loaded again', async () => {
    sharing = async () => { throw new Error('Fridge is busy.'); };
    open();
    fireEvent.click(await approve());
    expect(await screen.findByRole('alert')).toHaveTextContent('The accounts are made, but sharing failed: Fridge is busy.');
    cleanup();
    commonsRequest.mockClear();
    sharing = async () => ({ grants: [] });
    ask = { ...ASK, state: 'approved' };
    open();
    expect(await screen.findByText('Already approved.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Share again' }));
    expect(await screen.findByText(/The agent picks up its keys/)).toBeInTheDocument();
    expect(puts()).toEqual(SHARED);
  });

  it('waits for the Fridge, so nothing is approved without the sharing that was asked for', async () => {
    library = async () => { throw new Error('No connection.'); };
    open();
    expect(await screen.findByText('Could not load your Fridge: No connection.', { selector: '.admin-tester-ask *' })).toBeInTheDocument();
    expect(await approve()).toBeDisabled();
    expect(screen.queryByText(/Not in your Fridge/)).toBeNull();
    library = async () => ({ items: LIBRARY });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
  });

  it('shows the warning of a library with personal files', async () => {
    ask = { ...ASK, share: ['pokemon-gen1'] };
    open();
    expect(await screen.findByText(/Pokémon: Includes personal game files/)).toBeInTheDocument();
  });

  it('can be refused', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Refuse' }));
    expect(await screen.findByText('Refused. Nothing was made.')).toBeInTheDocument();
    expect(approved).toBe(0);
    expect(puts()).toEqual([]);
  });
});
