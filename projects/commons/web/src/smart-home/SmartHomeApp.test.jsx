import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SmartHomeApp from './SmartHomeApp';
import { fetchHomeState, rotateHomeToken } from './smartHomeApi';

const auth = vi.hoisted(() => ({ value: null }));
vi.mock('../auth/useCozyAuth', () => ({ useCozyAuth: () => auth.value }));
vi.mock('./smartHomeApi', () => ({ fetchHomeState: vi.fn(), rotateHomeToken: vi.fn(), resetHomeApiCache: vi.fn() }));
vi.mock('../components/ui/agent.js', () => ({ registerPageAgent: vi.fn(() => () => {}) }));

const supabase = {};
const open = (path = '/smart-home') => render(<MemoryRouter initialEntries={[path]}><SmartHomeApp /></MemoryRouter>);
const homeState = (overrides = {}) => ({
  profile: {
    has_ingest_token: true,
    layout: { rooms: [{ id: 'living_room', name: 'Living room', x: 0, y: 0, w: 60, h: 100 }, { id: 'bedroom', name: 'Bedroom', x: 60, y: 0, w: 40, h: 100 }] },
  },
  snapshot: {
    source_mode: 'live',
    received_at: new Date().toISOString(),
    summary: {},
    devices: [
      { entity_id: 'light.a', name: 'Floor lamp', room: 'living_room', category: 'light', state: 'on', x_pct: 20, y_pct: 20, attributes: {} },
      { entity_id: 'climate.b', name: 'Bedroom AC', room: 'bedroom', category: 'climate', state: 'idle', x_pct: 80, y_pct: 20, attributes: { current_f: 68 } },
    ],
  },
  ...overrides,
});

describe('SmartHomeApp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.value = { loading: false, user: { id: 'u1' }, supabase, signIn: vi.fn() };
  });

  it('shows the home and the room you pick', async () => {
    fetchHomeState.mockResolvedValue(homeState());
    open();
    expect(await screen.findByRole('heading', { level: 1, name: 'One light on, bedroom 68°' })).toBeVisible();
    const detail = screen.getByRole('region', { name: 'Selected room' });
    expect(within(detail).getByText('Floor lamp is on.')).toBeVisible();

    const bedroom = screen.getByRole('button', { name: 'Bedroom, 68°' });
    fireEvent.keyDown(bedroom, { key: 'Enter' });
    expect(bedroom).toHaveAttribute('aria-pressed', 'true');
    expect(within(detail).getByRole('heading', { name: 'Bedroom' })).toBeVisible();
  });

  it('asks for sign-in without requesting home data', () => {
    auth.value = { ...auth.value, user: null };
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    expect(auth.value.signIn).toHaveBeenCalledOnce();
    expect(fetchHomeState).not.toHaveBeenCalled();
  });

  it('labels the sample and never requests home data for it', async () => {
    open('/smart-home?sample');
    expect(await screen.findByText(/Sample apartment/)).toBeVisible();
    expect(fetchHomeState).not.toHaveBeenCalled();
  });

  it('says when signed-in readings are simulated', async () => {
    fetchHomeState.mockResolvedValue(homeState({ snapshot: { ...homeState().snapshot, source_mode: 'simulated' } }));
    open();
    expect(await screen.findByText(/These readings are simulated/)).toBeVisible();
  });

  it('creates a connection key for a home with no data', async () => {
    fetchHomeState.mockResolvedValue({ profile: { ...homeState().profile, has_ingest_token: false }, snapshot: null });
    rotateHomeToken.mockResolvedValue({ token: 'cch_example' });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Create connection key' }));
    expect(await screen.findByText('cch_example')).toBeVisible();
  });

  it('recovers from a failed first load', async () => {
    fetchHomeState.mockRejectedValueOnce(new Error('Network down')).mockResolvedValue(homeState());
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('Network down');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('group', { name: 'Apartment rooms' })).toBeVisible();
  });
});
