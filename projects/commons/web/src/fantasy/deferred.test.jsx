import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Fantasy from './Fantasy.jsx';
import { SNAPSHOT_V2 } from './fixture.js';

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));
vi.mock('../supabase', () => ({ auth: {
  getSession: async () => ({ access_token: 'admin' }),
  onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
} }));
vi.mock('./ClaimChoices.jsx', () => { throw new Error('gone after a deploy'); });
vi.mock('./ScorePath.jsx', () => { throw new Error('gone after a deploy'); });
vi.mock('./FantasyAdmin.jsx', () => { throw new Error('gone after a deploy'); });

beforeEach(() => {
  window.history.replaceState({}, '', '/fantasy?code=synthetic');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async url => ({ ok: true, status: 200, json: async () => {
    if (url.endsWith('/predictions/latest')) return structuredClone(SNAPSHOT_V2);
    if (url.endsWith('/espn/admin')) return { is_admin: true };
    return url.includes('/public/claims') ? [] : { season: 2027, has_profile: true, teams: [] };
  } })));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });

it('keeps the predictions when the team form or admin settings cannot load', async () => {
  render(<MemoryRouter><Fantasy /></MemoryRouter>);
  expect(await screen.findByText(/Team linking isn’t available/)).toBeInTheDocument();
  const entry = await screen.findByRole('button', { name: 'Admin' });
  fireEvent.click(entry);
  expect(await screen.findByText(/Admin settings couldn’t load/)).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'This week' })).toBeInTheDocument();
  fireEvent.click(entry);
  expect(screen.queryByText(/Admin settings couldn’t load/)).toBeNull();
});

it('keeps the matchup when the score chart cannot load', async () => {
  render(<MemoryRouter initialEntries={['/fantasy/1-2']}><Routes><Route path="/fantasy/*" element={<Fantasy />} /></Routes></MemoryRouter>);
  expect(await screen.findByText(/score chart couldn’t load/)).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Points by day' })).toBeInTheDocument();
});
