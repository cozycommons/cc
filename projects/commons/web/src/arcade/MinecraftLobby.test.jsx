import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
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
  getUrl: () => 'https://api.cozycommons.dev',
}));

describe('MinecraftLobby', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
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
            allowlist: [{ display_name: 'Matthew', username: 'Notch', verified: true, is_me: true }],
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
    expect(packLink.getAttribute('href')).toBe('https://api.cozycommons.dev/arcade/minecraft/prism-pack.zip');
    const shadersLink = screen.getByRole('link', { name: /\+ Shaders Pack/i });
    expect(shadersLink.getAttribute('href')).toBe('https://api.cozycommons.dev/arcade/minecraft/prism-pack.zip?preset=shaders');
    const minimalLink = screen.getByRole('link', { name: /Minimal vanilla pack/i });
    expect(minimalLink.getAttribute('href')).toBe('https://api.cozycommons.dev/arcade/minecraft/prism-pack.zip?preset=minimal');

    fireEvent.change(screen.getByPlaceholderText('Minecraft Java username'), { target: { value: 'notch' } });
    fireEvent.click(screen.getByRole('button', { name: /Verify & Allowlist/i }));

    expect(await screen.findByText(/Allowlisted as/i)).toBeTruthy();
    expect(screen.getAllByText('Notch').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: /Wake Server/i }));
    await waitFor(() => {
      expect(screen.getByText(/Online · Ready/i)).toBeTruthy();
    });
  });
});
