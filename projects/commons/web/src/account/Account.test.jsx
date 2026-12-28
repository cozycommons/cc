import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Account from './Account.jsx';

const mocked = vi.hoisted(() => ({ identity: null, request: vi.fn(), shown: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));
vi.mock('../components/commonsIdentity.js', () => ({
  useCommonsIdentity: () => mocked.identity,
  accountRequest: (...args) => mocked.request(...args),
  commonsRequest: async (path) => {
    if (path === '/cli/auth/challenge?code=ABCD-EFGH') return {status: 'pending', label: 'Studio', scopes: ['perf:read']};
    return path === '/fridge/nodes' ? { nodes: [] } : null;
  },
  showCommonsProfile: (...args) => mocked.shown(...args),
  signInToCommons: (...args) => mocked.signIn(...args),
  signOutOfCommons: (...args) => mocked.signOut(...args),
  commonsSupabase: () => null,
  safeReturnTo: (raw) => (typeof raw === 'string' && raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/account') ? raw : null),
  returnToFromReferrer: () => mocked.referrer ?? null,
}));

const sam = { user_id: 'u1', display_name: 'Sam', username: 'sam', email: 'sam@example.test', avatar_url: null };
const claude = { id: 'c1', client_name: 'Claude', redirect_host: 'claude.ai', scopes: ['commons:read', 'commons:edit'],
  approved_at: '2026-10-04T12:00:00Z', last_used_at: '2026-11-02T12:00:00Z' };

beforeEach(() => {
  mocked.identity = { status: 'signed-in', user: { id: 'u1' }, profile: sam };
  mocked.referrer = null;
  mocked.request.mockReset(); mocked.shown.mockReset(); mocked.signIn.mockReset();
});
afterEach(cleanup);
const open = () => render(<MemoryRouter initialEntries={['/account']}><Account /></MemoryRouter>);

it('asks signed-out visitors to sign in', () => {
  mocked.identity = { status: 'signed-out', user: null, profile: null };
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
  expect(mocked.signIn).toHaveBeenCalled();
  expect(mocked.request).not.toHaveBeenCalled();
  expect(screen.getByRole('link', { name: 'Play Arcade as a guest' })).toHaveAttribute('href', '/arcade');
});

it('says which account is signed in, and lets the player switch, sign out or go back', async () => {
  mocked.referrer = '/arcade?game=mw2';
  mocked.request.mockResolvedValue([]);
  open();
  const session = screen.getByRole('region', { name: 'Signed in' });
  expect(session).toHaveTextContent('sam@example.test');
  expect(session).toHaveTextContent('Commons user ID: u1');
  expect(within(session).getByRole('link', { name: 'Manage Cozy Apps you own' })).toHaveAttribute('href', 'https://apps.cozycommons.dev/manage');
  expect(screen.getByRole('link', { name: '← Back to Cozy Arcade' })).toHaveAttribute('href', '/arcade?game=mw2');
  fireEvent.click(within(session).getByRole('button', { name: 'Switch account' }));
  await waitFor(() => expect(mocked.signIn).toHaveBeenCalledWith('/arcade?game=mw2'));
  await waitFor(() => expect(within(session).getByRole('button', { name: 'Sign out' })).toBeEnabled());
  mocked.signOut.mockRejectedValueOnce(new Error('Network down'));
  fireEvent.click(within(session).getByRole('button', { name: 'Sign out' }));
  expect(await within(session).findByRole('alert')).toHaveTextContent('Network down');
});

it.each([['/dice/stats?view=duos', 'Dice'], ['/floor-planner', 'Floor Planner'], ['/connect', 'where you were']])('names the app %s came from', async (from, name) => {
  mocked.referrer = from;
  mocked.request.mockResolvedValue([]);
  open();
  expect(screen.getByRole('link', { name: `← Back to ${name}` })).toHaveAttribute('href', from);
  fireEvent.click(screen.getByRole('button', { name: 'Account: Sam' }));
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Account' })).getByRole('button', { name: 'Switch account' }));
  await waitFor(() => expect(mocked.signIn).toHaveBeenCalledWith(from));
});

it('renames the Commons profile and shows it in the header', async () => {
  mocked.request.mockImplementation(async (path) => (path === '/connections' ? [] : { ...sam, display_name: 'Sam H' }));
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Edit name' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Display name' }), { target: { value: '  Sam H ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(mocked.shown).toHaveBeenCalledWith(expect.objectContaining({ display_name: 'Sam H' })));
  expect(mocked.request).toHaveBeenCalledWith('/profile', { method: 'PATCH', body: { display_name: 'Sam H' } });
  expect(await screen.findByRole('button', { name: 'Edit name' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Arcade' })).toHaveAttribute('href', '/arcade');
});

it('updates the mutable unique profile handle and links to Tape', async () => {
  mocked.request.mockImplementation(async (path) => (path === '/connections' ? [] : { ...sam, username: 'sam-ho' }));
  open();
  expect(screen.getByRole('link', { name: '@sam' })).toHaveAttribute('href', '/tape/@sam');
  fireEvent.click(screen.getByRole('button', { name: 'Edit handle' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Profile handle' }), { target: { value: ' @Sam-Ho ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save handle' }));
  await waitFor(() => expect(mocked.shown).toHaveBeenCalledWith(expect.objectContaining({ username: 'sam-ho' })));
  expect(mocked.request).toHaveBeenCalledWith('/profile', { method: 'PATCH', body: { username: 'sam-ho' } });
});

it('lists connected agents and disconnects one after confirming', async () => {
  mocked.request.mockImplementation(async (path) => (path === '/connections' ? [claude] : null));
  open();
  const row = (await screen.findByText('Claude')).closest('li');
  expect(row).toHaveTextContent('claude.ai');
  expect(row).toHaveTextContent('Read and save changes');
  fireEvent.click(within(row).getByRole('button', { name: 'Disconnect' }));
  fireEvent.click(within(row).getByRole('button', { name: 'Disconnect Claude' }));
  await waitFor(() => expect(screen.queryByText('Claude')).not.toBeInTheDocument());
  expect(mocked.request).toHaveBeenCalledWith('/connections/c1', { method: 'DELETE' });
  expect(screen.getByText('No agents connected.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Setup steps' })).toHaveAttribute('href', '/connect');
});

it('shows why connections are unavailable and keeps the profile usable', async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/connections') throw new Error('Agent connections are unavailable.');
    return { beli: null };
  });
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent('Agent connections are unavailable.');
  expect(screen.getByRole('button', { name: 'Edit name' })).toBeInTheDocument();
});

const openAt = (entry) => render(<MemoryRouter initialEntries={[entry]}><Account /></MemoryRouter>);

it("connects Beli on the page an agent's #beli link opens, without keeping the password", async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/connections') return [];
    if (path === '/linked-accounts') return { beli: null, resy: null, espn: null, partiful: null };
    return { status: 'linked', account: { id: 'b1', label: 'beli' } };
  });
  openAt('/account#beli');
  const row = (await screen.findByText('Beli')).closest('li');
  fireEvent.change(within(row).getByLabelText('Beli email or phone'), { target: { value: ' sam@example.test ' } });
  fireEvent.change(within(row).getByLabelText('Beli password'), { target: { value: 'synthetic-password' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Connect Beli' }));
  expect(await within(row).findByText('Connected')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith('/linked-accounts/beli',
    { method: 'POST', body: { login: 'sam@example.test', password: 'synthetic-password' } });
  expect(within(row).queryByLabelText('Beli password')).not.toBeInTheDocument();
  expect(within(row).getByRole('button', { name: 'Update password' })).toBeInTheDocument();
  const resy = screen.getByText('Resy').closest('li');
  expect(within(resy).queryByLabelText('Resy password')).not.toBeInTheDocument();
});

it('shows a Beli refusal and clears the password for another try', async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/connections') return [];
    if (path === '/linked-accounts') return { beli: { id: 'b1', label: 'beli' }, resy: null, espn: null, partiful: null };
    throw new Error('Beli did not accept that email or phone number and password.');
  });
  openAt('/account');
  const row = (await screen.findByText('Beli')).closest('li');
  fireEvent.click(within(row).getByRole('button', { name: 'Update password' }));
  fireEvent.change(within(row).getByLabelText('Beli email or phone'), { target: { value: 'sam@example.test' } });
  fireEvent.change(within(row).getByLabelText('Beli password'), { target: { value: 'wrong' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Save password' }));
  expect(await within(row).findByRole('alert')).toHaveTextContent('did not accept');
  expect(within(row).getByLabelText('Beli password')).toHaveValue('');
  expect(within(row).getByText('Connected')).toBeInTheDocument();
});

it("connects Resy on the page an agent's #resy link opens, leaving Beli closed", async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/connections') return [];
    if (path === '/linked-accounts') return { beli: null, resy: null, espn: null, partiful: null };
    return { status: 'linked', account: { id: 'r1', label: 'resy' } };
  });
  openAt('/account#resy');
  const row = (await screen.findByText('Resy')).closest('li');
  expect(row).toHaveAttribute('id', 'resy');
  expect(within(screen.getByText('Beli').closest('li')).queryByLabelText('Beli password')).not.toBeInTheDocument();
  expect(within(row).getByLabelText('Resy email')).toHaveAttribute('type', 'email');
  fireEvent.change(within(row).getByLabelText('Resy email'), { target: { value: ' sam@example.test ' } });
  fireEvent.change(within(row).getByLabelText('Resy password'), { target: { value: 'synthetic-password' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Connect Resy' }));
  expect(await within(row).findByText('Connected')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith('/linked-accounts/resy',
    { method: 'POST', body: { login: 'sam@example.test', password: 'synthetic-password' } });
  expect(within(row).queryByLabelText('Resy password')).not.toBeInTheDocument();
});

it('shows a Resy refusal and clears the password', async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/connections') return [];
    if (path === '/linked-accounts') return { beli: null, resy: null, espn: null, partiful: null };
    throw new Error('This Resy account is connected to another Cozy Commons user. Sign in as that user to manage it.');
  });
  openAt('/account#resy');
  const row = (await screen.findByText('Resy')).closest('li');
  fireEvent.change(within(row).getByLabelText('Resy email'), { target: { value: 'kim@example.test' } });
  fireEvent.change(within(row).getByLabelText('Resy password'), { target: { value: 'synthetic-password' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Connect Resy' }));
  expect(await within(row).findByRole('alert')).toHaveTextContent('another Cozy Commons user');
  expect(within(row).getByLabelText('Resy password')).toHaveValue('');
  expect(within(row).getByText('Not connected')).toBeInTheDocument();
});

it('connects ESPN by email, asks which league, and keeps the password only until then', async () => {
  const leagues = [{ league_id: 999, name: 'Synthetic League', team_name: 'Squad' }, { league_id: 1001, name: 'Other League', team_name: 'Squad' }];
  mocked.request.mockImplementation(async (path, options) => {
    if (path === '/connections') return [];
    if (path === '/linked-accounts') return { beli: null, resy: null, espn: null, partiful: null };
    if (!options.body.league_id) return { status: 'league_selection_required', season: 2027, leagues };
    return { status: 'linked', account: { id: 'e1', label: 'espn', league_id: 1001, season: 2027 } };
  });
  openAt('/account#espn');
  const row = (await screen.findByText('ESPN')).closest('li');
  fireEvent.change(within(row).getByLabelText('ESPN email'), { target: { value: ' sam@example.test ' } });
  fireEvent.change(within(row).getByLabelText('ESPN password'), { target: { value: 'synthetic-password' } });
  fireEvent.click(within(row).getByRole('checkbox', { name: 'Set my lineup automatically each day' }));
  fireEvent.click(within(row).getByRole('button', { name: 'Connect ESPN' }));
  const choice = await within(row).findByRole('combobox', { name: 'Which league?' });
  expect(within(row).getByLabelText('ESPN password')).toHaveValue('synthetic-password');
  fireEvent.change(choice, { target: { value: '1001' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Connect this league' }));
  expect(await within(row).findByText('Connected · League 1001, 2027 season')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenNthCalledWith(3, '/linked-accounts/espn', { method: 'POST', body: {
    login: 'sam@example.test', password: 'synthetic-password', enable_automation: false } });
  expect(mocked.request).toHaveBeenNthCalledWith(4, '/linked-accounts/espn', { method: 'POST', body: {
    login: 'sam@example.test', password: 'synthetic-password', league_id: 1001, season: 2027, enable_automation: false } });
  expect(within(row).queryByLabelText('ESPN password')).not.toBeInTheDocument();
});

it('connects ESPN from cookies and clears espn_s2 after a refusal', async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/connections') return [];
    if (path === '/linked-accounts') return { beli: null, resy: null, espn: null, partiful: null };
    throw new Error('This ESPN team is already set up on Cozy Commons. If it is yours, sign in with your ESPN email and password to connect it.');
  });
  openAt('/account#espn');
  const row = (await screen.findByText('ESPN')).closest('li');
  fireEvent.click(within(row).getByRole('button', { name: 'Use cookies instead' }));
  expect(within(row).queryByLabelText('ESPN password')).not.toBeInTheDocument();
  fireEvent.change(within(row).getByLabelText('League ID'), { target: { value: '999' } });
  fireEvent.change(within(row).getByLabelText('Season (ending year)'), { target: { value: '2027' } });
  fireEvent.change(within(row).getByLabelText('espn_s2 cookie'), { target: { value: ' synthetic-s2 ' } });
  fireEvent.change(within(row).getByLabelText('SWID cookie'), { target: { value: '{SYNTHETIC}' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Connect ESPN' }));
  expect(await within(row).findByRole('alert')).toHaveTextContent('already set up');
  expect(mocked.request).toHaveBeenCalledWith('/linked-accounts/espn/cookies', { method: 'POST', body: {
    league_id: 999, season: 2027, espn_s2: 'synthetic-s2', swid: '{SYNTHETIC}', enable_automation: true } });
  expect(within(row).getByLabelText('espn_s2 cookie')).toHaveValue('');
  expect(within(row).getByLabelText('SWID cookie')).toHaveValue('{SYNTHETIC}');
});

it('connects Partiful with a phone number and then the texted code', async () => {
  mocked.request.mockImplementation(async (path, options) => {
    if (path === '/connections') return [];
    if (path === '/linked-accounts') return { beli: null, resy: null, espn: null, partiful: null };
    if (path === '/linked-accounts/partiful/code') return { status: 'code_sent', phone: '+18185551234' };
    if (options.body.code !== '123456') throw new Error('Partiful did not accept that code. Check it or send a new one.');
    return { status: 'linked', account: { id: 'p1', label: 'partiful' } };
  });
  openAt('/account#partiful');
  const row = (await screen.findByText('Partiful')).closest('li');
  fireEvent.change(within(row).getByLabelText('Partiful phone number'), { target: { value: ' (818) 555-1234 ' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Text me a code' }));
  expect(await within(row).findByText('Code sent to +18185551234.')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith('/linked-accounts/partiful/code', { method: 'POST', body: { phone: '(818) 555-1234' } });
  fireEvent.change(within(row).getByLabelText('Code from Partiful'), { target: { value: '000000' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Connect Partiful' }));
  expect(await within(row).findByRole('alert')).toHaveTextContent('did not accept that code');
  expect(within(row).getByLabelText('Code from Partiful')).toHaveValue('');
  fireEvent.change(within(row).getByLabelText('Code from Partiful'), { target: { value: ' 123456 ' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Connect Partiful' }));
  expect(await within(row).findByText('Connected')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenLastCalledWith('/linked-accounts/partiful',
    { method: 'POST', body: { phone: '+18185551234', code: '123456' } });
  expect(within(row).queryByLabelText('Code from Partiful')).not.toBeInTheDocument();
  expect(within(row).getByRole('button', { name: 'Sign in again' })).toBeInTheDocument();
});

it('lets the user change the Partiful number after a code was sent', async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/connections') return [];
    if (path === '/linked-accounts') return { beli: null, resy: null, espn: null, partiful: null };
    return { status: 'code_sent', phone: '+18185551234' };
  });
  openAt('/account#partiful');
  const row = (await screen.findByText('Partiful')).closest('li');
  fireEvent.change(within(row).getByLabelText('Partiful phone number'), { target: { value: '8185551234' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Text me a code' }));
  fireEvent.click(await within(row).findByRole('button', { name: 'Change number' }));
  expect(within(row).getByLabelText('Partiful phone number')).toHaveValue('8185551234');
  expect(within(row).queryByLabelText('Code from Partiful')).not.toBeInTheDocument();
});

it('claims a legacy ESPN team with its cce_ token, without an automation choice, and forgets the token', async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/connections') return [];
    if (path === '/linked-accounts') return { beli: null, resy: null, espn: null, partiful: null };
    return { status: 'linked', account: { id: 'e1', label: 'legacy', league_id: 999, season: 2027 } };
  });
  openAt('/account#espn');
  const row = (await screen.findByText('ESPN')).closest('li');
  fireEvent.click(within(row).getByRole('button', { name: 'Use a cce_ token from earlier setup' }));
  expect(within(row).queryByRole('checkbox')).not.toBeInTheDocument();
  expect(within(row).getByLabelText('cce_ token')).toHaveAttribute('type', 'password');
  fireEvent.change(within(row).getByLabelText('cce_ token'), { target: { value: ' cce_synthetic-token-value-0123 ' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Connect ESPN' }));
  expect(await within(row).findByText('Connected · League 999, 2027 season')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenLastCalledWith('/linked-accounts/espn/token',
    { method: 'POST', body: { token: 'cce_synthetic-token-value-0123' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Update sign-in' }));
  fireEvent.click(within(row).getByRole('button', { name: 'Use a cce_ token from earlier setup' }));
  expect(within(row).getByLabelText('cce_ token')).toHaveValue('');
});

it('starts Spotify OAuth from #spotify and navigates to the authorize URL', async () => {
  const navigate = vi.fn();
  mocked.request.mockImplementation(async (path) => {
    if (path === '/connections') return [];
    if (path === '/linked-accounts') return { beli: null, resy: null, espn: null, partiful: null, spotify: null };
    return { authorize_url: 'https://accounts.spotify.com/authorize?state=abc' };
  });
  render(<MemoryRouter initialEntries={['/account#spotify']}><Account navigate={navigate} /></MemoryRouter>);
  const row = (await screen.findByText('Spotify')).closest('li');
  expect(row).toHaveAttribute('id', 'spotify');
  fireEvent.click(within(row).getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith('https://accounts.spotify.com/authorize?state=abc'));
  expect(mocked.request).toHaveBeenCalledWith('/linked-accounts/spotify', { method: 'POST', body: {}, credentials: 'include' });
});

it('shows Spotify connected status and disconnects after confirmation', async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/connections') return [];
    if (path === '/linked-accounts') {
      return { beli: null, resy: null, espn: null, partiful: null, spotify: { id: 's1', label: 'warner', spotify_user_id: 'sp-1' } };
    }
    return null;
  });
  openAt('/account?spotify=connected#spotify');
  const row = (await screen.findByText('Spotify')).closest('li');
  expect(row).toHaveTextContent('Connected · sp-1');
  expect(within(row).getByRole('status')).toHaveTextContent('Spotify connected.');
  fireEvent.click(within(row).getByRole('button', { name: 'Disconnect' }));
  fireEvent.click(within(row).getByRole('button', { name: 'Disconnect Spotify' }));
  await waitFor(() => expect(within(row).getByText('Not connected')).toBeInTheDocument());
  expect(mocked.request).toHaveBeenCalledWith('/linked-accounts/spotify', { method: 'DELETE' });
});

it('shows an error when Spotify OAuth returns with ?spotify=error', async () => {
  mocked.request.mockImplementation(async (path) => {
    if (path === '/connections') return [];
    return { beli: null, resy: null, espn: null, partiful: null, spotify: null };
  });
  openAt('/account?spotify=error#spotify');
  const row = (await screen.findByText('Spotify')).closest('li');
  expect(within(row).getByRole('alert')).toHaveTextContent('did not finish');
});

it('passes safe ?next= return path to Google sign-in and rejects off-origin redirects', () => {
  mocked.identity = { status: 'signed-out', user: null, profile: null };
  openAt('/account?next=%2Farcade%3Fgame%3Drstris');
  fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
  expect(mocked.signIn).toHaveBeenCalledWith('/arcade?game=rstris');
  cleanup();
  mocked.signIn.mockReset();
  openAt('/account?next=https%3A%2F%2Fevil.example%2Fphish');
  fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
  expect(mocked.signIn).toHaveBeenCalledWith(null);
});

it('falls back to same-origin referrer when signed out without ?next=', () => {
  mocked.identity = { status: 'signed-out', user: null, profile: null };
  mocked.referrer = '/trips';
  openAt('/account');
  fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
  expect(mocked.signIn).toHaveBeenCalledWith('/trips');
});

it('redirects immediately when already signed in with an explicit ?next= path', () => {
  const navigate = vi.fn();
  render(<MemoryRouter initialEntries={['/account?next=%2Farcade']}><Account navigate={navigate} /></MemoryRouter>);
  expect(navigate).toHaveBeenCalledWith('/arcade');
});

it('drops the last account\'s connections when another tab switches account', async () => {
  mocked.request.mockImplementation(async (path) => (path === '/connections' ? [claude] : []));
  const view = open();
  expect((await screen.findAllByText(/Claude/)).length).toBeGreaterThan(0);
  mocked.request.mockImplementation(() => new Promise(() => {}));
  mocked.identity = { status: 'signed-in', user: { id: 'u2' }, profile: { ...sam, user_id: 'u2', display_name: 'Bo' } };
  view.rerender(<MemoryRouter initialEntries={['/account']}><Account /></MemoryRouter>);
  expect(screen.getByText('Loading connections…')).toBeInTheDocument();
});

it('restores the approval fragment after Google sign-in and opens the requested key', async () => {
  mocked.request.mockResolvedValue([]);
  const navigate = vi.fn();
  sessionStorage.setItem('cli-approval', 'ABCD-EFGH');
  const view = render(<MemoryRouter initialEntries={['/account']}><Account navigate={navigate} /></MemoryRouter>);
  expect(navigate).toHaveBeenCalledWith('/account#cli-approve?code=ABCD-EFGH');
  expect(sessionStorage.getItem('cli-approval')).toBeNull();
  view.unmount();
  render(<MemoryRouter initialEntries={['/account#cli-approve?code=ABCD-EFGH']}><Account /></MemoryRouter>);
  expect(await screen.findByRole('button', {name: 'Approve'})).toBeVisible();
  expect(screen.getByText('ABCD-EFGH')).toBeVisible();
});

it.each(['#access_token=callback', '#error=cancelled'])('keeps the approval code during %s', async hash => {
  mocked.request.mockResolvedValue([]);
  mocked.identity = {status: 'signed-out', user: null, profile: null};
  const start = render(<MemoryRouter initialEntries={['/account#cli-approve?code=ABCD-EFGH']}><Account /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', {name: 'Sign in'}));
  expect(mocked.signIn).toHaveBeenCalledWith(null);
  start.unmount();
  mocked.identity = {status: 'signed-in', user: {id: 'u1'}, profile: sam};
  const navigate = vi.fn();
  const callback = render(<MemoryRouter initialEntries={['/account' + hash]}><Account navigate={navigate} /></MemoryRouter>);
  expect(sessionStorage.getItem('cli-approval')).toBe('ABCD-EFGH');
  expect(navigate).not.toHaveBeenCalled();
  callback.unmount();
  render(<MemoryRouter initialEntries={['/account']}><Account navigate={navigate} /></MemoryRouter>);
  expect(navigate).toHaveBeenCalledWith('/account#cli-approve?code=ABCD-EFGH');
  expect(sessionStorage.getItem('cli-approval')).toBeNull();
  await screen.findByText('CLI & Automation Keys');
});

it('starts Google sign-in even if session storage is blocked', () => {
  mocked.identity = {status: 'signed-out', user: null, profile: null};
  render(<MemoryRouter initialEntries={['/account#cli-approve?code=ABCD-EFGH']}><Account /></MemoryRouter>);
  const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
  try {
    fireEvent.click(screen.getByRole('button', {name: 'Continue with Google'}));
    expect(mocked.signIn).toHaveBeenCalledWith(null);
  } finally {
    blocked.mockRestore();
  }
});
