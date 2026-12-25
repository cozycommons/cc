import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetSession = vi.fn();

vi.mock('../contexts/SupabaseContext', () => ({
  useSupabase: () => ({
    supabase: { auth: { getSession: mockGetSession } },
  }),
}));

vi.mock('../api', () => ({
  getUrl: () => 'https://api.example.test',
}));

import ArcadeShareBridge, { buildPlayerShareUrl } from './ArcadeShareBridge.jsx';

describe('ArcadeShareBridge', () => {
  beforeEach(() => {
    mockGetSession.mockReset();
    vi.restoreAllMocks();
  });

  it('builds isolated player share URLs cleanly', () => {
    expect(buildPlayerShareUrl('AbCd12345678', {
      apiUrl: 'https://api.example.test',
      room: 'HALO-42',
      token: 'wp.abc.def',
    })).toBe('https://api.example.test/arcade/s/AbCd12345678/?room=HALO-42#profile=wp.abc.def');
  });

  it('automatically mints a scoped profile token when already signed into Cozy Commons', async () => {
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'supa-jwt' } } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ token: 'wp.test.token' }),
    }));
    const navigateTo = vi.fn();

    render(
      <MemoryRouter initialEntries={['/arcade/s/kUeDaOZlxybnTvAB?room=BLOOD1']}>
        <Routes>
          <Route path="/arcade/s/:code" element={<ArcadeShareBridge navigateTo={navigateTo} />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(navigateTo).toHaveBeenCalledWith(
      'https://api.example.test/arcade/s/kUeDaOZlxybnTvAB/?room=BLOOD1#profile=wp.test.token',
    );
    expect(new Set(fetch.mock.calls.map(([url]) => url))).toEqual(new Set([
      'https://api.example.test/arcade/web-shares/kUeDaOZlxybnTvAB/profile-token',
    ]));
  });

  it('opens as a guest without asking for a profile when the session is anonymous', async () => {
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'anon', user: { is_anonymous: true } } } });
    vi.stubGlobal('fetch', vi.fn());
    const navigateTo = vi.fn();

    render(
      <MemoryRouter initialEntries={['/arcade/s/kUeDaOZlxybnTvAB']}>
        <Routes>
          <Route path="/arcade/s/:code" element={<ArcadeShareBridge navigateTo={navigateTo} />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('https://api.example.test/arcade/s/kUeDaOZlxybnTvAB/'));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('launches directly as guest when not signed in', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null } });
    const navigateTo = vi.fn();

    render(
      <MemoryRouter initialEntries={['/arcade/s/kUeDaOZlxybnTvAB']}>
        <Routes>
          <Route path="/arcade/s/:code" element={<ArcadeShareBridge navigateTo={navigateTo} />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(navigateTo).toHaveBeenCalledWith('https://api.example.test/arcade/s/kUeDaOZlxybnTvAB/');
  });
});
