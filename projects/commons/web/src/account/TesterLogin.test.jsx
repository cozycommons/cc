import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TesterLogin from './TesterLogin.jsx';

const mocked = vi.hoisted(() => ({
  getSession: vi.fn(),
  setSession: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));
vi.mock('../supabase.js', () => ({
  getClient: () => ({
    auth: {
      getSession: (...args) => mocked.getSession(...args),
      setSession: (...args) => mocked.setSession(...args),
    },
  }),
}));
vi.mock('../components/commonsIdentity.js', () => ({
  refreshCommonsIdentity: (...args) => mocked.refresh(...args),
  safeReturnTo: (raw) => (typeof raw === 'string' && raw.startsWith('/') && !raw.startsWith('//') ? raw : null),
  useCommonsIdentity: () => ({ status: 'signed-out', user: null, profile: null }),
  signInToCommons: vi.fn(),
  signOutOfCommons: vi.fn(),
}));

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

beforeEach(() => {
  mocked.getSession.mockReset().mockResolvedValue({ data: { session: null } });
  mocked.setSession.mockReset().mockResolvedValue({ error: null });
  mocked.refresh.mockReset().mockResolvedValue();
});

it('redeems the fragment code, strips the hash, establishes the session, and navigates', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ access_token: 'tok-1', refresh_token: 'ref-1', test_user_id: 'u-1', label: 'Sprout QA' }),
  });
  vi.stubGlobal('fetch', fetchMock);
  window.history.replaceState(null, '', '/account/tester-login#code=secret-code-12345678&next=%2Ffridge');
  const navigate = vi.fn();

  render(<MemoryRouter><TesterLogin navigate={navigate} /></MemoryRouter>);

  await waitFor(() => expect(navigate).toHaveBeenCalledWith('/fridge'));
  expect(window.location.hash).toBe('');
  expect(fetchMock).toHaveBeenCalledWith('https://api.example.test/account/tester-login/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'secret-code-12345678' }),
  });
  expect(mocked.setSession).toHaveBeenCalledWith({ access_token: 'tok-1', refresh_token: 'ref-1' });
});

it('asks for confirmation before replacing an existing signed-in human session', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ access_token: 'tok-1', refresh_token: 'ref-1', test_user_id: 'u-1', label: 'Sprout QA' }),
  });
  vi.stubGlobal('fetch', fetchMock);
  mocked.getSession.mockResolvedValue({
    data: { session: { user: { id: 'human-1', email: 'matt@example.test', is_anonymous: false, app_metadata: {} } } },
  });
  window.history.replaceState(null, '', '/account/tester-login#code=secret-code-12345678&next=%2Fadmin');
  const navigate = vi.fn();

  render(<MemoryRouter><TesterLogin navigate={navigate} /></MemoryRouter>);

  expect(await screen.findByText(/matt@example.test/)).toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Switch to test account' }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
});

it('shows an error when no code is present', async () => {
  window.history.replaceState(null, '', '/account/tester-login');
  render(<MemoryRouter><TesterLogin navigate={vi.fn()} /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Missing sign-in code');
});
