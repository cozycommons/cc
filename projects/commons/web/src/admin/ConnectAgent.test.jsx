import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Admin from './Admin.jsx';
import { adminRequest } from './api.js';

vi.mock('./api.js', () => ({ adminRequest: vi.fn() }));
vi.mock('./Analytics.jsx', () => ({ default: () => null }));
const auth = vi.hoisted(() => ({ changed: null }));
vi.mock('../supabase.js', () => ({ getClient: () => ({ auth: { onAuthStateChange: (changed) => (auth.changed = changed) && ({ data: { subscription: { unsubscribe: vi.fn() } } }), signInWithOAuth: vi.fn() } }) }));

afterEach(cleanup);

let accounts;
let answers;

beforeEach(() => {
  accounts = [];
  answers = [];
  adminRequest.mockReset();
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/session') return { id: 'admin' };
    if (path === '/test-accounts') return { test_accounts: accounts };
    if (options?.method === 'POST') { answers.push(options.body); return { label: 'Agent' }; }
    if (path === '/test-connects/ABCD-2345') return { code: 'ABCD-2345', name: 'Studio Mac' };
    throw Object.assign(new Error('This request has expired. Ask your agent for a new link.'), { status: 404 });
  });
});

const visit = (code) => render(<MemoryRouter initialEntries={[`/admin?section=testers&connect=${code}`]}><Admin /></MemoryRouter>);

it('shows only the question, and connects with one tap', async () => {
  visit('ABCD-2345');
  expect(await screen.findByRole('heading', { name: 'Let “Studio Mac” in?' })).toBeInTheDocument();
  expect(screen.getByLabelText('Code')).toHaveTextContent('ABCD-2345');
  expect(screen.queryByRole('navigation', { name: 'Admin sections' })).not.toBeInTheDocument();
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
  expect(await screen.findByRole('heading', { name: 'Allowed' })).toBeInTheDocument();
  expect(answers).toEqual([{ allow: true }]);
});

it('says what the chosen account can open, and can refuse', async () => {
  accounts = [{ id: 'a', label: 'Agent', opens_everything: true }, { id: 'b', label: 'Kids tester', opens_everything: false }];
  visit('ABCD-2345');
  fireEvent.change(await screen.findByLabelText('Signs in as'), { target: { value: 'b' } });
  expect(screen.getByText('Open only the Fridge files you chose for this account')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Don’t allow' }));
  expect(await screen.findByRole('heading', { name: 'Not allowed' })).toBeInTheDocument();
  expect(answers).toEqual([{ allow: false }]);
});

it('explains an expired link', async () => {
  visit('ZZZZ-2345');
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Ask your agent for a new link'));
  expect(screen.queryByRole('button', { name: 'Allow' })).not.toBeInTheDocument();
});

it('stays put when the phone switches to the agent and back', async () => {
  accounts = [{ id: 'a', label: 'Agent', opens_everything: true }, { id: 'b', label: 'Kids tester', opens_everything: false }];
  visit('ABCD-2345');
  act(() => auth.changed('INITIAL_SESSION', { user: { id: 'me' } }));
  fireEvent.change(await screen.findByLabelText('Signs in as'), { target: { value: 'b' } });
  act(() => auth.changed('SIGNED_IN', { user: { id: 'me' } }));
  expect(screen.getByLabelText('Signs in as')).toHaveValue('b');
  act(() => auth.changed('SIGNED_IN', { user: { id: 'someone-else' } }));
  expect(screen.queryByLabelText('Signs in as')).not.toBeInTheDocument();
  await screen.findByLabelText('Signs in as');
});
