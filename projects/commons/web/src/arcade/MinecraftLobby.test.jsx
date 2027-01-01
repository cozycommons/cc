import React from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import MinecraftLobby from './MinecraftLobby';

const mockSupabase = {
  auth: {
    getSession: vi.fn().mockResolvedValue({ data: { session: { access_token: 'tok-1' } } }),
    onAuthStateChange: vi.fn().mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } }),
  },
};

vi.mock('../contexts/SupabaseContext', () => ({
  useSupabase: () => ({ supabase: mockSupabase }),
}));

vi.mock('../api', () => ({
  getUrl: () => 'https://api.invalid',
}));

describe('MinecraftLobby', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function openLobby() {
    render(<MemoryRouter initialEntries={['/arcade/minecraft']}><MinecraftLobby /></MemoryRouter>);
  }

  const status = (state) => ({
    ok: true,
    json: async () => ({ server: { state }, me: { linked: false }, allowlist: [] }),
  });

  it('shows guests the sign-in gate without claiming the server is unconfigured', async () => {
    mockSupabase.auth.getSession.mockResolvedValueOnce({ data: { session: null } });
    openLobby();
    await screen.findByText('Sign in to play Beta Minecraft');
    expect(screen.queryByText('Not configured')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Wake Server' })).toBeNull();
  });

  it('recovers from a failed status request without showing a fake empty allowlist', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(status('asleep')));
    openLobby();
    await screen.findByText('Status unavailable');
    expect(screen.queryByText(/No Cozy members/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh server status' }));
    await screen.findByRole('button', { name: 'Wake Server' });
    expect(screen.queryByText('Status unavailable')).toBeNull();
  });

  it('ignores an old refresh after waking and clears startup feedback when the server is online', async () => {
    let answer;
    const delayed = new Promise((resolve) => { answer = resolve; });
    const fetch = vi.fn().mockResolvedValueOnce(status('asleep')).mockReturnValueOnce(delayed)
      .mockResolvedValueOnce(status('starting')).mockResolvedValue(status('online'));
    vi.stubGlobal('fetch', fetch);
    openLobby();
    const wake = await screen.findByRole('button', { name: 'Wake Server' });
    const refresh = screen.getByRole('button', { name: 'Refresh server status' });
    fireEvent.click(refresh);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    fireEvent.click(wake);
    await screen.findByText(/check automatically/);
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
    await act(async () => answer(status('asleep')));
    expect(screen.queryByRole('button', { name: 'Wake Server' })).toBeNull();
    fireEvent.click(refresh);
    await screen.findByText('Online · Ready');
    expect(screen.queryByText(/Waking/)).toBeNull();
  });

  it('continues checking automatically after a transient unreachable wake status', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const fetch = vi.fn().mockResolvedValueOnce(status('asleep')).mockResolvedValueOnce(status('starting'))
        .mockResolvedValueOnce(status('unreachable')).mockResolvedValue(status('online'));
      vi.stubGlobal('fetch', fetch);
      openLobby();
      fireEvent.click(await screen.findByRole('button', { name: 'Wake Server' }));
      await screen.findByText(/check automatically/);
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(screen.getByText('Unreachable')).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(14999));
      expect(fetch).toHaveBeenCalledTimes(3);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByText('Online · Ready')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts the manual import URL beside the pack controls when copying fails', async () => {
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Denied'));

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(status('online')));
    openLobby();
    await screen.findByText('Online · Ready');
    fireEvent.click(screen.getByRole('button', { name: 'Copy Import URL' }));
    const url = await screen.findByText('https://api.invalid/arcade/minecraft/prism-pack.zip');
    expect(url.closest('section').getAttribute('aria-labelledby')).toBe('mc-guide-heading');
  });

  it('shows hibernating status, links a Minecraft username, and wakes the server', async () => {
    const fetchMock = vi.fn(async (url, opts) => {
      if (url.endsWith('/arcade/minecraft/status')) {
        return {
          ok: true,
          json: async () => ({
            server: {
              configured: true,
              running: false,
              ready: false,
              state: 'asleep',
              players_online: 0,
              address: 'cozycommons.dev:25565',
              version: 'Beta 1.7.3',
            },
            me: { linked: false, username: null, verified: false },
            allowlist: [],
          }),
        };
      }
      if (url.endsWith('/arcade/minecraft/link') && opts.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            me: { linked: true, username: 'Notch', verified: true },
            sync: { synced: true, reloaded: false },
            allowlist: [
              { display_name: 'Matthew', username: 'Notch', verified: true, is_me: true, has_profile: true },
              { display_name: 'Katherine', commons_username: 'katherine', username: 'Jeb_', verified: true, is_me: false, has_profile: true },
              { display_name: 'Steve', commons_username: 'steve', username: 'SteveMC', verified: true, is_me: false, has_profile: false },
            ],
          }),
        };
      }
      if (url.endsWith('/arcade/minecraft/wake') && opts.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            server: {
              configured: true,
              running: true,
              ready: true,
              state: 'online',
              players_online: 0,
              address: 'cozycommons.dev:25565',
              version: 'Beta 1.7.3',
            },
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <MemoryRouter initialEntries={['/arcade/minecraft']}>
        <MinecraftLobby />
      </MemoryRouter>
    );

    expect(await screen.findByText(/Asleep · 0 MB RAM/i)).toBeTruthy();
    const packLink = screen.getByRole('link', { name: /Download Cozy QoL Pack/i });
    expect(packLink.getAttribute('href')).toBe('https://api.invalid/arcade/minecraft/prism-pack.zip');
    const shadersLink = screen.getByRole('link', { name: /\+ Shaders Pack/i });
    expect(shadersLink.getAttribute('href')).toBe('https://api.invalid/arcade/minecraft/prism-pack.zip?preset=shaders');
    const minimalLink = screen.getByRole('link', { name: /Minimal vanilla pack/i });
    expect(minimalLink.getAttribute('href')).toBe('https://api.invalid/arcade/minecraft/prism-pack.zip?preset=minimal');

    fireEvent.input(screen.getByPlaceholderText('Minecraft Java username'), { target: { value: 'notch' } });
    fireEvent.click(screen.getByRole('button', { name: /Verify & Allowlist/i }));

    expect(await screen.findByText(/Allowlisted as/i)).toBeTruthy();
    expect(screen.getAllByText('Notch').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole('link', { name: 'Matthew' }).getAttribute('href')).toBe('/arcade/profile');
    expect(screen.getByRole('link', { name: 'Katherine' }).getAttribute('href')).toBe('/arcade/profile/katherine');
    // Inactive Minecraft-only member must NOT be linked to a 404 profile page (#18)
    expect(screen.queryByRole('link', { name: 'Steve' })).toBeNull();
    expect(screen.getByText('Steve')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Wake Server/i }));
    await waitFor(() => {
      expect(screen.getByText(/Online · Ready/i)).toBeTruthy();
    });
  });

  it('starts the Sprout Audio Companion, plays a due FSRS card, reveals it, and submits a grade', async () => {
    const reviews = [];
    const fetchMock = vi.fn(async (url, opts) => {
      if (url.endsWith('/arcade/minecraft/status')) {
        return {
          ok: true,
          json: async () => ({
            server: {
              configured: true,
              running: false,
              ready: false,
              state: 'asleep',
              players_online: 0,
              address: 'cozycommons.dev:25565',
              version: 'Beta 1.7.3',
            },
            me: { linked: true, username: 'Notch', verified: true },
            allowlist: [
              { display_name: 'Matthew', username: 'Notch', verified: true, is_me: true, has_profile: true },
              { display_name: 'Katherine', commons_username: 'katherine', username: 'Jeb_', verified: true, is_me: false, has_profile: true },
            ],
          }),
        };
      }
      if (url.endsWith('/arcade/minecraft/sprout/deck')) {
        return {
          ok: true,
          json: async () => ({
            connected: true,
            lane: 'cantonese',
            stats: { due_cards: 1, total_cards: 1, mastered_cards: 0 },
            due_cards: [
              {
                id: 'card-42',
                canto_trad: '到咗未？',
                canto_jyutping: 'dou3 zo2 mei6',
                mando_trad: '到了嗎？',
                mando_pinyin: 'dào le ma',
                english: 'There yet?',
                bridge_note: 'Completed action: HK 咗 ↔ TW 了.',
              },
            ],
            all_cards: [],
            phrase_packs: [],
            situational: {
              bed_enter: [
                {
                  id: 'mc-bed-1',
                  canto_trad: '早唞喇！',
                  canto_jyutping: 'zou2 tau2 laa3',
                  mando_trad: '早點休息！',
                  mando_pinyin: 'zǎo diǎn xiū xi',
                  english: 'Goodnight!',
                  bridge_note: 'HK 早唞 ↔ TW 早點休息.',
                },
              ],
            },
          }),
        };
      }
      if (url.endsWith('/arcade/minecraft/companion/stream')) {
        return { ok: true, body: null };
      }
      if (url.endsWith('/arcade/minecraft/sprout/review') && opts.method === 'POST') {
        reviews.push(JSON.parse(opts.body));
        return { ok: true, json: async () => ({ ok: true, review: { card_id: 'card-42', rating: 3 } }) };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <MemoryRouter initialEntries={['/arcade/minecraft']}>
        <MinecraftLobby />
      </MemoryRouter>
    );

    expect(await screen.findByText(/Sprout Ear-First Audio Companion/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Start Audio Companion/i }));

    expect(await screen.findByText(/Synced with Sprout · 1 due FSRS cards/i)).toBeTruthy();
    const cantoBtn = screen.getByRole('button', { name: 'HK Cantonese' });
    const mandoBtn = screen.getByRole('button', { name: 'TW Mandarin' });
    expect(cantoBtn.getAttribute('aria-pressed')).toBe('true');
    expect(mandoBtn.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(mandoBtn);
    expect(mandoBtn.getAttribute('aria-pressed')).toBe('true');
    expect(cantoBtn.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(cantoBtn);

    fireEvent.click(screen.getByRole('button', { name: /Speak Sprout Card/i }));
    expect(await screen.findByText(/Listen first/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Reveal/i }));
    expect(await screen.findByText('到咗未？')).toBeTruthy();
    expect(screen.getByText('There yet?')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /3 Good/i }));
    await waitFor(() => {
      expect(reviews).toEqual([{ card_id: 'card-42', rating: 3 }]);
    });
  });
});
