import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ auth: null }));

vi.mock('./useDiceAuth.js', () => ({ useDiceAuth: () => mocks.auth }));
vi.mock('./DiceHeader.jsx', () => ({ default: () => null }));
vi.mock('./pages/Home.jsx', () => ({ default: () => <p>Dice home</p> }));
vi.mock('./pages/LiveLobby.jsx', () => ({ default: ({ auth }) => <p>Live lobby for {auth.profile.user_id}</p> }));
vi.mock('./pages/LiveGame.jsx', () => ({ default: () => <p>Live game</p> }));
vi.mock('./pages/VirtualDice.jsx', () => ({ default: () => <p>Virtual Dice</p> }));
vi.mock('./pages/EloLeaderboard.jsx', () => ({ default: () => <p>ELO players</p> }));
vi.mock('./pages/Tournaments.jsx', () => ({ default: () => <p>Tournament directory</p> }));

import { diceV2Api } from './v2/client.js';
import DiceApp from './App.jsx';
import { peekDiceResource, writeDiceResource } from './resourceCache.js';

const renderDice = (path = '/dice/live') => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes><Route path="/dice/*" element={<DiceApp />} /></Routes>
  </MemoryRouter>,
);

describe('Dice game links', () => {
  afterEach(() => {
    localStorage.removeItem('dice.ui.v2');
    vi.restoreAllMocks();
  });

  it.each(['/dice/demo', '/dice/demo?v2=1'])('returns from %s to the original homepage', (path) => {
    mocks.auth = { user: null, loading: false };
    renderDice(path);
    expect(screen.getByRole('region', { name: 'Scoring' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Play' }));
    expect(screen.getByText('Dice home')).toBeInTheDocument();
    expect(localStorage.getItem('dice.ui.v2')).toBeNull();
  });

  it.each(['/dice', '/dice?v2=1', '/dice?v2=0'])('always shows the original homepage on %s and clears stale v2 storage', (path) => {
    mocks.auth = { user: null, loading: false };
    localStorage.setItem('dice.ui.v2', '1');
    renderDice(path);
    expect(screen.getByText('Dice home')).toBeInTheDocument();
    expect(localStorage.getItem('dice.ui.v2')).toBeNull();
  });

  it('allows opening the classic live scorer via ?v2=0 without setting storage', () => {
    mocks.auth = { user: { id: 'u1' }, profile: { user_id: 'u1' }, token: 'token', loading: false };
    localStorage.setItem('dice.ui.v2', '1');
    renderDice('/dice/live/m1?v2=0');
    expect(screen.getByText('Live game')).toBeInTheDocument();
    expect(localStorage.getItem('dice.ui.v2')).toBeNull();
  });

  it.each(['', '?v2=1'])('opens live scoring without opting into a new homepage (%s)', async (query) => {
    mocks.auth = { user: { id: 'u1' }, profile: { user_id: 'u1' }, token: 'token', loading: false };
    vi.spyOn(diceV2Api, 'getLivePulse').mockResolvedValue(null);
    vi.spyOn(diceV2Api, 'getLiveGame').mockRejectedValue(new Error('Game unavailable'));
    renderDice('/dice/live/m1' + query);
    expect(await screen.findByText('Game unavailable')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Play' }));
    expect(screen.getByText('Dice home')).toBeInTheDocument();
    expect(localStorage.getItem('dice.ui.v2')).toBeNull();
  });
});

describe('Dice private route auth hydration', () => {
  it('waits for profile registration before mounting a direct live route', () => {
    mocks.auth = {
      user: { id: 'u1' }, token: 'token', profile: null, loading: true,
      signIn: vi.fn(), signOut: vi.fn(),
    };
    const view = renderDice();
    expect(screen.queryByText(/Live lobby/)).not.toBeInTheDocument();

    mocks.auth = { ...mocks.auth, profile: { user_id: 'u1' }, loading: false };
    view.rerender(<MemoryRouter initialEntries={['/dice/live']}><Routes><Route path="/dice/*" element={<DiceApp />} /></Routes></MemoryRouter>);
    expect(screen.getByText('Live lobby for u1')).toBeInTheDocument();
  });

  it('remounts route state when the signed-in identity changes', () => {
    mocks.auth = {
      user: { id: 'u1' }, token: 'token-1', profile: { user_id: 'u1' }, loading: false,
      signIn: vi.fn(), signOut: vi.fn(),
    };
    const view = renderDice();
    expect(screen.getByText('Live lobby for u1')).toBeInTheDocument();

    mocks.auth = {
      ...mocks.auth, user: { id: 'u2' }, token: 'token-2', profile: { user_id: 'u2' },
    };
    view.rerender(<MemoryRouter initialEntries={['/dice/live']}><Routes><Route path="/dice/*" element={<DiceApp />} /></Routes></MemoryRouter>);
    expect(screen.getByText('Live lobby for u2')).toBeInTheDocument();
  });

  it.each(['/dice/live', '/dice/live/match-1'])('redirects an anonymous direct visit to %s', async (path) => {
    mocks.auth = {
      user: null, token: null, profile: null, loading: false,
      signIn: vi.fn(), signOut: vi.fn(),
    };
    renderDice(path);
    expect(await screen.findByText('Dice home')).toBeInTheDocument();
    expect(screen.queryByText('Live game')).not.toBeInTheDocument();
  });

  it('keeps the old players URL as a redirect to ELO player discovery', async () => {
    mocks.auth = {
      user: null, token: null, profile: null, loading: false,
      signIn: vi.fn(), signOut: vi.fn(),
    };
    renderDice('/dice/players');

    expect(await screen.findByText('ELO players')).toBeInTheDocument();
  });

  it('serves the tournament directory directly', async () => {
    mocks.auth = {
      user: null, token: null, profile: null, loading: false,
      signIn: vi.fn(), signOut: vi.fn(),
    };
    renderDice('/dice/tournaments');

    expect(await screen.findByText('Tournament directory')).toBeInTheDocument();
  });

  it('drops viewer-specific cached reads when a signed-in viewer signs out, but not on sign-in', () => {
    mocks.auth = { user: null, token: null, profile: null, loading: false, signIn: vi.fn(), signOut: vi.fn() };
    writeDiceResource('games:all', ['public']);
    const tree = () => <MemoryRouter initialEntries={['/dice']}><Routes><Route path="/dice/*" element={<DiceApp />} /></Routes></MemoryRouter>;
    const view = render(tree());

    mocks.auth = { ...mocks.auth, user: { id: 'u1' }, token: 'token', profile: { user_id: 'u1' } };
    view.rerender(tree());
    expect(peekDiceResource('games:all')).toEqual(['public']);

    writeDiceResource('game:g1:u1', { id: 'g1', players: [{ user_id: 'u1' }] });
    mocks.auth = { ...mocks.auth, user: null, token: null, profile: null };
    view.rerender(tree());
    expect(peekDiceResource('game:g1:u1')).toBeUndefined();
  });
});
