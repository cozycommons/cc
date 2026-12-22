import React from 'react';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MemoryRouter} from 'react-router-dom';
import KidsArcade from './KidsArcade.jsx';

const shared = vi.hoisted(() => ({
  session: {user: {id: 'alice'}, access_token: 'test-token'},
  bundle: {
    installed: true,
    games: [
      {id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', group: 'Classic Games'},
      {id: 'halo-ce', title: 'Halo: Combat Evolved', kind: 'web_bundle', group: 'Xbox Games'},
      {id: 'bubble-meadow', title: 'Bubble Meadow', kind: 'web_bundle', group: 'Kids', description: 'Aim and match bubbles.'},
      {id: 'feed-toy', title: 'Silly Head', kind: 'flash', group: 'Kids', description: 'Tap and discover.'},
    ],
  },
  profile: {
    das_ms: 200,
    kids: {hidden_ids: [], hold_to_exit: false, muted: false, preset: 'all'},
  },
}));

const mockSupabase = vi.hoisted(() => ({
  auth: {
    getSession: async () => ({data: {session: shared.session}}),
    onAuthStateChange: () => ({data: {subscription: {unsubscribe() {}}}}),
  },
}));

vi.mock('../contexts/SupabaseContext', () => ({useSupabase: () => ({supabase: mockSupabase})}));
vi.mock('../api', () => ({getUrl: () => 'http://localhost:8000'}));

beforeEach(() => {
  localStorage.clear();
  shared.session = {user: {id: 'alice'}, access_token: 'test-token'};
  shared.profile = {
    das_ms: 200,
    kids: {hidden_ids: [], hold_to_exit: false, muted: false, preset: 'all'},
  };
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => ({
    ok: true,
    json: async () => {
      if (url.endsWith('/arcade/package')) return shared.bundle;
      if (url.endsWith('/arcade/profile')) return shared.profile;
      if (url.endsWith('/arcade/profile/kids') && options.method === 'PUT') return JSON.parse(options.body);
      if (url.endsWith('/fridge/library')) return {items: []};
      if (url.endsWith('/arcade/sessions') && options.method === 'POST') {
        const body = JSON.parse(options.body);
        if (body.game === 'bubble-meadow') {
          return {id: 'sess-1', game: 'bubble-meadow', kind: 'web_bundle', launch_url: 'http://localhost:8000/arcade/w/wl.abc.def/'};
        }
        return {id: 'sess-2', game: body.game, kind: 'flash'};
      }
      return {};
    },
  })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('KidsArcade', () => {
  it('injects the dedicated /arcade-kids.webmanifest and filters strictly to group: Kids', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);

    expect(await screen.findByRole('button', {name: 'Play Bubble Meadow'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Play Silly Head'})).toBeInTheDocument();
    expect(screen.queryByText(/Boxhead/)).toBeNull();
    expect(screen.queryByText(/Halo/)).toBeNull();
    expect(screen.queryByRole('link', {name: /Open Full Cozy Arcade/i})).toBeNull();

    const manifest = document.head.querySelector('link[rel="manifest"]');
    expect(manifest?.getAttribute('href')).toBe('/arcade-kids.webmanifest');
  });

  it('respects profile-level kids.hidden_ids and launches web_bundle inside the stage iframe', async () => {
    shared.profile.kids.hidden_ids = ['feed-toy'];
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);

    const playBtn = await screen.findByRole('button', {name: 'Play Bubble Meadow'});
    expect(screen.queryByRole('button', {name: 'Play Silly Head'})).toBeNull();

    fireEvent.click(playBtn);
    const frame = await screen.findByTitle('Bubble Meadow game');
    expect(frame.getAttribute('src')).toBe('http://localhost:8000/arcade/w/wl.abc.def/');

    // Exit returns cleanly to the shelf
    fireEvent.pointerDown(screen.getByRole('button', {name: /Back to Cozy Kids/i}));
    await waitFor(() => expect(screen.queryByTitle('Bubble Meadow game')).toBeNull());
    expect(screen.getByRole('button', {name: 'Play Bubble Meadow'})).toBeInTheDocument();
  });

  it('launches Flash Kids games in the isolated /arcade/frame player', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Silly Head'}));
    const frame = await screen.findByTitle('Silly Head game');
    expect(frame.getAttribute('src')).toBe('http://localhost:8000/arcade/frame');
  });
});
