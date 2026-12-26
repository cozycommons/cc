import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FridgeSharing from './FridgeSharing.jsx';

const mocked = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../components/commonsIdentity.js', () => ({ commonsRequest: (...args) => mocked.request(...args) }));

const lib = (library_id, label, published_at) => ({ library_id, label, app: 'arcade', kind: 'game', bytes: 2048, published_at });
const items = [
  lib('old', 'pokemon-gen1', '2026-12-23T00:00:00Z'),
  lib('new', 'pokemon-gen1', '2026-12-24T00:00:00Z'),
  lib('bf', 'openbf', '2026-12-24T00:00:00Z'),
  lib('bo', 'bo1-web', '2026-12-24T00:00:00Z'),
];
let shared;

beforeEach(() => {
  shared = new Map();
  mocked.request.mockReset();
  mocked.request.mockImplementation(async (path, options) => {
    const list = () => ({ grants: [...shared.values()] });
    if (path === '/fridge/grants' && !options) return list();
    if (path === '/fridge/grants/search') return { people: 'robin-lee'.includes(options.body.username) ? [{ user_id: 'u1', username: 'robin-lee', name: 'Robin' }] : [] };
    if (path === '/fridge/grants/person') {
      if (options.body.grantee !== 'robin@example.test') throw Object.assign(new Error('no'), { code: 'not_found' });
      return { grantee_user_id: 'u1', grantee_name: 'Robin' };
    }
    const { shared: on, library_ids: ids = [...shared.keys()] } = options.body;
    for (const id of ids) {
      if (on) shared.set(id, { library_id: id, grantee_user_id: 'u1', grantee_name: 'Robin', expires_at: null });
      else shared.delete(id);
    }
    return list();
  });
});
afterEach(cleanup);

async function addRobin() {
  fireEvent.change(await screen.findByLabelText('Their username or email'), { target: { value: 'robin@example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  return screen.findByRole('region', { name: 'What Robin can open' });
}

it('adds a person, gives full kids access with one switch, and takes it all back', async () => {
  render(<FridgeSharing items={items} />, { wrapper: MemoryRouter });
  const panel = await addRobin();
  expect(within(panel).getByText('Still needed for full access: Pokémon.')).toBeInTheDocument();
  expect(within(panel).getByText('Always on')).toBeInTheDocument();
  expect(within(panel).getByText('Can’t be shared')).toBeInTheDocument();
  expect(within(panel).getByText(/Only share this with an account of your own/)).toBeInTheDocument();

  fireEvent.click(within(panel).getByRole('switch', { name: 'Pokémon' }));
  expect(await screen.findByText('Robin has full access to the kids arcade.')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenLastCalledWith('/fridge/grants', {
    method: 'PUT', body: { grantee_user_id: 'u1', shared: true, library_ids: ['new'] },
  });

  fireEvent.click(screen.getByRole('button', { name: 'Remove all' }));
  expect(await screen.findByText('Robin can no longer open any of your files.')).toBeInTheDocument();
  expect(shared.size).toBe(0);
  expect(screen.getByRole('switch', { name: 'Pokémon' })).not.toBeChecked();
});

it('suggests usernames while typing and adds the one that is tapped', async () => {
  render(<FridgeSharing items={items} />, { wrapper: MemoryRouter });
  const input = await screen.findByLabelText('Their username or email');
  fireEvent.change(input, { target: { value: 'r' } });
  expect(screen.getByText('Type at least 2 letters of a username, or a full email.')).toBeInTheDocument();
  fireEvent.change(input, { target: { value: '@Rob' } });
  fireEvent.click(await screen.findByRole('button', { name: /@robin-lee/ }));
  const panel = await screen.findByRole('region', { name: 'What Robin can open' });
  expect(within(panel).getByText('@robin-lee')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith('/fridge/grants/search', { method: 'POST', body: { username: 'rob' } });
  fireEvent.click(within(panel).getByRole('switch', { name: 'Pokémon' }));
  expect(await screen.findByText('Robin has full access to the kids arcade.')).toBeInTheDocument();
  expect(within(panel).getByText('@robin-lee')).toBeInTheDocument();
});

it('never searches for a typed email or shows it afterwards, and says when nothing matches', async () => {
  render(<FridgeSharing items={items} />, { wrapper: MemoryRouter });
  fireEvent.change(await screen.findByLabelText('Their username or email'), { target: { value: 'zzz' } });
  expect(await screen.findByText(/^No matches\./)).toBeInTheDocument();
  mocked.request.mockClear();
  await addRobin();
  expect(mocked.request.mock.calls.map(([path]) => path)).not.toContain('/fridge/grants/search');
  expect(document.body).not.toHaveTextContent('robin@example.test');
});

it('offers the newest files to someone who holds only an older copy, and removes every copy', async () => {
  shared.set('old', { library_id: 'old', grantee_user_id: 'u1', grantee_name: 'Robin', expires_at: null });
  render(<FridgeSharing items={items} />, { wrapper: MemoryRouter });
  expect(await screen.findByText(/Robin is missing the newest files/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('switch', { name: 'Pokémon' }));
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Pokémon' })).toBeChecked());
  fireEvent.click(screen.getByRole('switch', { name: 'Pokémon' }));
  await waitFor(() => expect(shared.size).toBe(0));
});

it('shows active test accounts as quick-pick chips for one-click read-only sharing', async () => {
  mocked.request.mockImplementation(async (path, options) => {
    const list = () => ({ grants: [...shared.values()] });
    if (path === '/fridge/grants' && !options) return list();
    if (path === '/account/test-accounts/summary') {
      return { test_accounts: [{ user_id: 'u-tester', label: 'Sprout QA' }] };
    }
    const { shared: on, library_ids: ids = [...shared.keys()] } = options.body;
    for (const id of ids) {
      if (on) shared.set(id, { library_id: id, grantee_user_id: 'u-tester', grantee_name: 'Sprout QA', expires_at: null });
      else shared.delete(id);
    }
    return list();
  });
  render(<FridgeSharing items={items} />, { wrapper: MemoryRouter });
  expect(await screen.findByRole('button', { name: 'Sprout QA (Test)' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('switch', { name: 'Star Wars Battlefront' }));
  await waitFor(() => expect(mocked.request).toHaveBeenCalledWith('/fridge/grants', {
    method: 'PUT',
    body: { grantee_user_id: 'u-tester', shared: true, library_ids: ['bf'] },
  }));
});

it('explains an unknown email, and never leaves the page empty when the list fails', async () => {
  render(<FridgeSharing items={items} />, { wrapper: MemoryRouter });
  fireEvent.change(await screen.findByLabelText('Their username or email'), { target: { value: 'nobody@example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('They need to sign in to Cozy Commons once first');
  cleanup();

  mocked.request.mockRejectedValueOnce(new Error('Offline'));
  render(<FridgeSharing items={items} />, { wrapper: MemoryRouter });
  expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByLabelText('Their username or email')).toBeInTheDocument();
});

it('turns everything on at once, but keeps personal game files off for a real person', async () => {
  render(<FridgeSharing items={[...items, lib('halo', 'halo-ce', '2026-12-24T00:00:00Z')]} />, { wrapper: MemoryRouter });
  await addRobin();
  fireEvent.click(screen.getByRole('button', { name: 'Turn on all' }));
  expect(screen.getByRole('switch', { name: 'Halo: Combat Evolved' })).toBeChecked();
  expect(screen.getByRole('switch', { name: 'Star Wars Battlefront' })).toBeChecked();
  await waitFor(() => expect([...shared.keys()].sort()).toEqual(['bf', 'halo']));
  expect(screen.getByRole('switch', { name: 'Pokémon' })).not.toBeChecked();
});

it('moves switches at once, saves them in order, and puts a refused one back', async () => {
  render(<FridgeSharing items={items} />, { wrapper: MemoryRouter });
  await addRobin();
  const answers = [];
  mocked.request.mockImplementation((path, options) => new Promise((resolve, reject) => { answers.push({ options, resolve, reject }); }));
  fireEvent.click(screen.getByRole('switch', { name: 'Pokémon' }));
  fireEvent.click(screen.getByRole('switch', { name: 'Star Wars Battlefront' }));
  expect(screen.getByRole('switch', { name: 'Pokémon' })).toBeChecked();
  expect(screen.getByRole('switch', { name: 'Star Wars Battlefront' })).toBeChecked();
  expect(screen.getByText('Saving…')).toBeInTheDocument();
  await waitFor(() => expect(answers).toHaveLength(1));
  answers[0].resolve({ grants: [{ library_id: 'new', grantee_user_id: 'u1', grantee_name: 'Robin' }] });
  await waitFor(() => expect(answers).toHaveLength(2));
  expect(answers[1].options.body.library_ids).toEqual(['bf']);
  answers[1].reject(new Error('Offline'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Star Wars Battlefront' })).not.toBeChecked());
  expect(screen.getByRole('switch', { name: 'Pokémon' })).toBeChecked();
});

it('says a test account already opens everything instead of listing switches', async () => {
  mocked.request.mockImplementation(async (path) => (path === '/account/test-accounts/summary'
    ? { test_accounts: [{ user_id: 'u-tester', label: 'Agent', opens_everything: true }] } : { grants: [] }));
  render(<FridgeSharing items={items} />, { wrapper: MemoryRouter });
  expect(await screen.findByText(/Can open everything in your Fridge/)).toBeInTheDocument();
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Change this in Test accounts' })).toHaveAttribute('href', '/admin?section=testers');
});
