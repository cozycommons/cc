import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FridgeSharing from './FridgeSharing.jsx';
import FridgeShares from './FridgeShares.jsx';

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
  render(<FridgeSharing items={items} />);
  const panel = await addRobin();
  expect(within(panel).getByText('Every other kids game is already on for everyone.')).toBeInTheDocument();
  expect(within(panel).getAllByRole('switch')).toHaveLength(2);
  fireEvent.click(within(panel).getByRole('button', { name: 'Pick one by one' }));
  expect(within(panel).getByText('Can’t be shared')).toBeInTheDocument();
  expect(within(panel).getByText(/Only share this with an account of your own/)).toBeInTheDocument();

  fireEvent.click(within(panel).getByRole('switch', { name: 'Kids arcade' }));
  expect(screen.getByText('Robin has full access to the kids arcade.')).toBeInTheDocument();
  expect(await screen.findByText('Saved')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenLastCalledWith('/fridge/grants', {
    method: 'PUT', body: { grantee_user_id: 'u1', shared: true, library_ids: ['new'] },
  });

  fireEvent.click(screen.getByRole('button', { name: 'Remove all' }));
  await waitFor(() => expect(shared.size).toBe(0));
  expect(screen.getByRole('switch', { name: 'Kids arcade' })).not.toBeChecked();
});

it('suggests usernames while typing and adds the one that is tapped', async () => {
  render(<FridgeSharing items={items} />);
  const input = await screen.findByLabelText('Their username or email');
  fireEvent.change(input, { target: { value: 'r' } });
  expect(screen.getByText('Type at least 2 letters of a username, or a full email.')).toBeInTheDocument();
  fireEvent.change(input, { target: { value: '@Rob' } });
  fireEvent.click(await screen.findByRole('button', { name: /@robin-lee/ }));
  const panel = await screen.findByRole('region', { name: 'What Robin can open' });
  expect(within(panel).getByText('@robin-lee')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith('/fridge/grants/search', { method: 'POST', body: { username: 'rob' } });
  fireEvent.click(within(panel).getByRole('switch', { name: 'Kids arcade' }));
  expect(await screen.findByText('Robin has full access to the kids arcade.')).toBeInTheDocument();
  expect(within(panel).getByText('@robin-lee')).toBeInTheDocument();
});

it('never searches for a typed email or shows it afterwards, and says when nothing matches', async () => {
  render(<FridgeSharing items={items} />);
  fireEvent.change(await screen.findByLabelText('Their username or email'), { target: { value: 'zzz' } });
  expect(await screen.findByText(/^No matches\./)).toBeInTheDocument();
  mocked.request.mockClear();
  await addRobin();
  expect(mocked.request.mock.calls.map(([path]) => path)).not.toContain('/fridge/grants/search');
  expect(document.body).not.toHaveTextContent('robin@example.test');
});

it('offers the newest files to someone who holds only an older copy, and removes every copy', async () => {
  shared.set('old', { library_id: 'old', grantee_user_id: 'u1', grantee_name: 'Robin', expires_at: null });
  render(<FridgeSharing items={items} />);
  expect(await screen.findByText(/Robin is missing the newest files/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('switch', { name: 'Kids arcade' }));
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Kids arcade' })).toBeChecked());
  fireEvent.click(screen.getByRole('switch', { name: 'Kids arcade' }));
  await waitFor(() => expect(shared.size).toBe(0));
});

it('flips at once, sends quick taps together, and keeps only the last answer', async () => {
  const many = [...items, lib('h', 'halo-ce', '2026-12-24T00:00:00Z'), lib('m', 'mw2', '2026-12-24T00:00:00Z')];
  render(<FridgeSharing items={many} />);
  const panel = await addRobin();
  const answer = mocked.request.getMockImplementation();
  const puts = [];
  let release;
  mocked.request.mockImplementation((path, options) => {
    puts.push(options.body);
    return puts.length > 1 ? answer(path, options) : new Promise((done) => { release = () => done(answer(path, options)); });
  });
  fireEvent.click(within(panel).getByRole('button', { name: 'Pick one by one' }));
  const tap = (name) => fireEvent.click(within(panel).getByRole('switch', { name }));
  tap('Kids arcade');
  tap('Halo: Combat Evolved');
  tap('Modern Warfare 2');
  tap('Star Wars Battlefront');
  expect(within(panel).getByRole('switch', { name: 'Games' })).toBeChecked();
  tap('Halo: Combat Evolved');
  expect(within(panel).getByRole('switch', { name: 'Games' })).not.toBeChecked();
  expect(within(panel).getByText('Saving…')).toBeInTheDocument();
  release();
  expect(await within(panel).findByText('Saved')).toBeInTheDocument();
  expect(puts).toHaveLength(3);
  expect([...shared.keys()].sort()).toEqual(['bf', 'm', 'new']);
  expect(within(panel).getByRole('switch', { name: 'Halo: Combat Evolved' })).not.toBeChecked();
});

it('switches back and says so when a change does not save', async () => {
  render(<FridgeSharing items={items} />);
  const panel = await addRobin();
  mocked.request.mockRejectedValueOnce(new TypeError('Load failed'));
  fireEvent.click(within(panel).getByRole('switch', { name: 'Games' }));
  expect(within(panel).getByRole('switch', { name: 'Games' })).toBeChecked();
  expect(await screen.findByRole('alert')).toHaveTextContent('That did not save, so it was switched back.');
  expect(within(panel).getByRole('switch', { name: 'Games' })).not.toBeChecked();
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
  render(<FridgeSharing items={items} />);
  expect(await screen.findByRole('button', { name: 'Sprout QA (Test)' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('switch', { name: 'Games' }));
  await waitFor(() => expect(mocked.request).toHaveBeenCalledWith('/fridge/grants', {
    method: 'PUT',
    body: { grantee_user_id: 'u-tester', shared: true, library_ids: ['bf'] },
  }));
});

it('explains an unknown email, and never leaves the page empty when the list fails', async () => {
  render(<FridgeSharing items={items} />);
  fireEvent.change(await screen.findByLabelText('Their username or email'), { target: { value: 'nobody@example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('They need to sign in to Cozy Commons once first');
  cleanup();

  mocked.request.mockRejectedValueOnce(new Error('Offline'));
  render(<FridgeSharing items={items} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByLabelText('Their username or email')).toBeInTheDocument();
});

const everythingTester = async (path) => (path === '/account/test-accounts/summary'
  ? { test_accounts: [{ user_id: 'u-tester', label: 'Agent', opens_everything: true }] } : { grants: [] });

it('says a test account already opens everything instead of offering switches that cannot stick', async () => {
  mocked.request.mockImplementation(everythingTester);
  render(<FridgeSharing items={items} />, { wrapper: MemoryRouter });
  expect(await screen.findByText(/Can open everything in your Fridge/)).toBeInTheDocument();
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Remove all' })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'turn that off in Test accounts' })).toHaveAttribute('href', '/admin?section=testers');
});

it('names test accounts that open everything when sharing one file', async () => {
  mocked.request.mockImplementation(everythingTester);
  render(<FridgeShares item={items[2]} title="Battlefront" open onOpenChange={() => {}} />, { wrapper: MemoryRouter });
  expect(await screen.findByText(/Your test accounts can open this too.*Agent/)).toBeInTheDocument();
  expect(screen.queryByText(/Private to you/)).not.toBeInTheDocument();
});
