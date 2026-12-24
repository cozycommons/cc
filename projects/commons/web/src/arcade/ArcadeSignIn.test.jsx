import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => ({
  identity: { status: 'signed-out', user: null, profile: null }, signIn: vi.fn(), session: null, supabase: null,
}));
mocked.supabase = {
  auth: {
    getSession: async () => ({ data: { session: mocked.session } }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
  },
};
vi.mock('../components/commonsIdentity.js', () => ({
  useCommonsIdentity: () => mocked.identity,
  signInToCommons: (...args) => mocked.signIn(...args),
  signOutOfCommons: vi.fn(),
}));
vi.mock('../contexts/SupabaseContext', () => ({ useSupabase: () => ({ supabase: mocked.supabase }) }));
vi.mock('../api', () => ({ getUrl: () => 'https://api.example.test' }));

import ArcadeProfile from './ArcadeProfile.jsx';
import ArcadeSaves from './ArcadeSaves.jsx';
import Bo1Lobby from './Bo1Lobby.jsx';
import Mw3Lobby from './Mw3Lobby.jsx';
import H1Lobby from './H1Lobby.jsx';
import HaloLobby from './HaloLobby.jsx';
import LauncherPage from './LauncherPage.jsx';
import MinecraftLobby from './MinecraftLobby.jsx';
import OpenbfLobby from './OpenbfLobby.jsx';

const PAGES = [
  ['/arcade/bo1', Bo1Lobby], ['/arcade/mw3', Mw3Lobby], ['/arcade/h1', H1Lobby], ['/arcade/halo', HaloLobby], ['/arcade/openbf', OpenbfLobby],
  ['/arcade/minecraft', MinecraftLobby], ['/arcade/launcher', LauncherPage],
  ['/arcade/profile', ArcadeProfile], ['/arcade/saves', ArcadeSaves],
];
const SIGNED_OUT = { status: 'signed-out', user: null, profile: null };
const ALICE = { status: 'signed-in', user: { id: 'alice' }, profile: { user_id: 'alice', display_name: 'Alice', email: 'alice@example.test' } };

function open(path, Page) {
  return render(<MemoryRouter initialEntries={[path]}><Routes><Route path={`${path.split('?')[0]}/:code?`} element={<Page />} /></Routes></MemoryRouter>);
}

describe('Arcade sign-in', () => {
  beforeEach(() => {
    mocked.identity = SIGNED_OUT; mocked.session = null;
    mocked.signIn.mockReset(); mocked.signIn.mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
  });

  it.each(PAGES)('asks for the same sign-in on %s and comes back to it', async (path, Page) => {
    open(`${path}?play=1`, Page);
    expect(await screen.findByRole('heading', { name: /^Sign in to / })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: 'Continue with Google' }));
    expect(mocked.signIn).toHaveBeenCalledWith(`${path}?play=1`);
  });

  it.each(PAGES)('shows who is signed in on %s', async (path, Page) => {
    mocked.identity = ALICE;
    open(path, Page);
    fireEvent.click(await screen.findByRole('button', { name: 'Account: Alice' }));
    expect(screen.getByRole('navigation', { name: 'Account' }).textContent).toContain('alice@example.test');
    expect(screen.getByRole('button', { name: 'Switch account' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Your arcade profile' }).getAttribute('href')).toBe('/arcade/profile');
  });

  it.each(PAGES.slice(0, 5))('treats an anonymous Dice guest as signed out on %s', async (path, Page) => {
    mocked.session = { access_token: 'anonymous', user: { id: 'guest', is_anonymous: true } };
    open(path, Page);
    expect(await screen.findByRole('link', { name: 'Continue with Google' })).toBeTruthy();
    await waitFor(() => expect(fetch.mock.calls.filter(([, options]) => options?.headers?.Authorization)).toEqual([]));
  });

  it('leaves a modified click to the browser', async () => {
    open('/arcade/bo1', Bo1Lobby);
    const link = await screen.findByRole('link', { name: 'Continue with Google' });
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link, { ctrlKey: true });
    expect(mocked.signIn).not.toHaveBeenCalled();
    expect(link.getAttribute('href')).toBe('/account?next=%2Farcade%2Fbo1');
  });
});
