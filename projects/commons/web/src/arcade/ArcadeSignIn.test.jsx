import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import Mw2Lobby from './Mw2Lobby.jsx';
import Mw3Lobby from './Mw3Lobby.jsx';
import H1Lobby from './H1Lobby.jsx';
import HaloLobby from './HaloLobby.jsx';
import LauncherPage from './LauncherPage.jsx';
import MinecraftLobby from './MinecraftLobby.jsx';
import OpenbfLobby from './OpenbfLobby.jsx';

const PAGES = [
  ['/arcade/bo1', Bo1Lobby], ['/arcade/mw2', Mw2Lobby], ['/arcade/mw3', Mw3Lobby], ['/arcade/h1', H1Lobby], ['/arcade/halo', HaloLobby], ['/arcade/openbf', OpenbfLobby],
  ['/arcade/minecraft', MinecraftLobby], ['/arcade/launcher', LauncherPage],
  ['/arcade/profile', ArcadeProfile], ['/arcade/saves', ArcadeSaves],
];
const SIGNED_OUT = { status: 'signed-out', user: null, profile: null };
const ALICE = { status: 'signed-in', user: { id: 'alice' }, profile: { user_id: 'alice', display_name: 'Alice', email: 'alice@example.test' } };

function open(path, Page) {
  return render(<MemoryRouter initialEntries={[path]}><Routes><Route path={`${path.split('?')[0]}/:code?`} element={<Page />} /></Routes></MemoryRouter>);
}

function makePad(index, { id = `Controller ${index + 1}`, buttons = {}, axes = [0, 0, 0, 0] } = {}) {
  const list = Array.from({ length: 16 }, (_, idx) => ({
    pressed: Boolean(buttons[idx]),
    value: buttons[idx] ? 1 : 0,
  }));
  return { index, id, connected: true, buttons: list, axes };
}

describe('Arcade sign-in', () => {
  beforeEach(() => {
    mocked.identity = SIGNED_OUT; mocked.session = null;
    mocked.signIn.mockReset(); mocked.signIn.mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
  });

  afterEach(() => {
    delete document.documentElement.dataset.couch;
    delete document.documentElement.dataset.couchFocus;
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

  it.each(PAGES.slice(0, 6))('treats an anonymous Dice guest as signed out on %s', async (path, Page) => {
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

  it('supports couch gamepad D-pad focus, A activation, and B back navigation on signed-out lobbies', async () => {
    let rafQueue = [];
    let nowMs = 1000;
    let currentPads = [makePad(0)];
    const origGetGamepads = navigator.getGamepads;
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: () => currentPads,
    });
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const stepFrame = (dt = 200) => {
      nowMs += dt;
      const queued = rafQueue.splice(0, rafQueue.length);
      act(() => {
        for (const cb of queued) cb(nowMs);
      });
    };

    try {
      render(
        <MemoryRouter initialEntries={['/arcade/halo']}>
          <Routes>
            <Route path="/arcade" element={<div data-testid="arcade-home">Arcade Home</div>} />
            <Route path="/arcade/halo/:code?" element={<HaloLobby />} />
          </Routes>
        </MemoryRouter>,
      );

      const continueLink = await screen.findByRole('link', { name: 'Continue with Google' });
      const allGamesLink = screen.getByRole('link', { name: '← All Games' });
      const guestLink = screen.getByRole('link', { name: 'Play a classic game as a guest' });

      // Step through focusables with D-pad Down and verify all key sign-in controls are reachable.
      const visited = new Set();
      for (let i = 0; i < 6; i += 1) {
        currentPads = [makePad(0, { buttons: { 13: true } })];
        stepFrame(200);
        visited.add(document.activeElement);
        expect(document.documentElement.dataset.couchFocus).toBe('true');
        if (visited.has(allGamesLink) && visited.has(continueLink) && visited.has(guestLink)) break;
        currentPads = [makePad(0)];
        stepFrame(50);
      }
      expect(visited.has(allGamesLink)).toBe(true);
      expect(visited.has(continueLink)).toBe(true);
      expect(visited.has(guestLink)).toBe(true);

      // Move D-pad Down until Continue with Google is focused, then press A to activate it.
      for (let i = 0; i < 6 && document.activeElement !== continueLink; i += 1) {
        currentPads = [makePad(0)];
        stepFrame(50);
        currentPads = [makePad(0, { buttons: { 13: true } })];
        stepFrame(200);
      }
      expect(document.activeElement).toBe(continueLink);

      currentPads = [makePad(0)];
      stepFrame(50);
      currentPads = [makePad(0, { buttons: { 0: true } })];
      stepFrame(50);
      expect(mocked.signIn).toHaveBeenCalledWith('/arcade/halo');

      // Press B to navigate back to /arcade.
      currentPads = [makePad(0)];
      stepFrame(50);
      currentPads = [makePad(0, { buttons: { 1: true } })];
      stepFrame(50);
      expect(await screen.findByTestId('arcade-home')).toBeTruthy();
    } finally {
      perfSpy.mockRestore();
      rafSpy.mockRestore();
      cafSpy.mockRestore();
      Object.defineProperty(navigator, 'getGamepads', {
        configurable: true,
        value: origGetGamepads,
      });
    }
  });
});
