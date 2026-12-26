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
let named;
let allowed;

beforeEach(() => {
  accounts = [];
  answers = [];
  named = [];
  allowed = false;
  adminRequest.mockReset();
  adminRequest.mockImplementation(async (path, options) => {
    if (path === '/session') return { id: 'admin' };
    if (path === '/test-accounts') return { test_accounts: accounts };
    if (options?.method === 'POST') { answers.push(options.body); return { labels: ['Agent'] }; }
    if (path === '/test-connects/ABCD-2345') return { code: 'ABCD-2345', name: 'Studio Mac', accounts: named, allowed };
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
  expect(screen.getByText('Open only the Fridge files you chose for Kids tester')).toBeInTheDocument();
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
  act(() => auth.changed('TOKEN_REFRESHED', { user: { id: 'someone-else' } }));
  expect(screen.queryByLabelText('Signs in as')).not.toBeInTheDocument();
  await screen.findByLabelText('Signs in as');
});

it('connects several people at once, by name', async () => {
  named = [{ label: 'Player 1', is_new: false, opens_everything: false }, { label: 'Player 2', is_new: true, opens_everything: true }];
  visit('ABCD-2345');
  expect((await screen.findAllByRole('listitem')).map((item) => item.textContent)).toEqual(expect.arrayContaining(['Player 1 Already yours', 'Player 2 New test account']));
  expect(screen.getByText('Open only the Fridge files you chose for Player 1')).toBeInTheDocument();
  expect(screen.getByText('Open everything in your Fridge, including things you add later')).toBeInTheDocument();
  expect(screen.getByText('Use your apps as 2 separate people')).toBeInTheDocument();
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
  await screen.findByRole('heading', { name: 'Allowed' });
  expect(answers).toEqual([{ allow: true }]);
});

it('says so when the link was allowed already', async () => {
  allowed = true;
  visit('ABCD-2345');
  expect(await screen.findByRole('heading', { name: 'Allowed' })).toBeInTheDocument();
});
