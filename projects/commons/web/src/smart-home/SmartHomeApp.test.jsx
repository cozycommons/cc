import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SmartHomeApp from './SmartHomeApp';
import { fetchHomeState, rotateHomeToken, updateHomeProfile } from './smartHomeApi';
import { LAYOUT_STORAGE_KEY } from './layoutSchema.js';

const auth = vi.hoisted(() => ({ value: null }));
vi.mock('../auth/useCozyAuth', () => ({ useCozyAuth: () => auth.value }));
vi.mock('./smartHomeApi', () => ({
  fetchHomeState: vi.fn(),
  rotateHomeToken: vi.fn(),
  resetHomeApiCache: vi.fn(),
  updateHomeProfile: vi.fn(),
}));
vi.mock('../components/ui/agent.js', () => ({ registerPageAgent: vi.fn(() => () => {}) }));
vi.mock('use-webmcp-tool', () => ({ useWebMCP: vi.fn() }));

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
    window.localStorage.removeItem(LAYOUT_STORAGE_KEY);
    auth.value = { loading: false, user: { id: 'u1' }, supabase, signIn: vi.fn() };
  });

  it('shows the live home and the room you pick', async () => {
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

  it('starts signed-out visitors in interactive simulated mode and asks for sign-in on Home Assistant mode', async () => {
    auth.value = { ...auth.value, user: null };
    open();
    expect(await screen.findByRole('navigation', { name: 'Scenes' })).toBeVisible();
    expect(fetchHomeState).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('radio', { name: 'Home Assistant' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    expect(auth.value.signIn).toHaveBeenCalledOnce();
    expect(fetchHomeState).not.toHaveBeenCalled();
  });

  it('lets you run scenes, toggle lights, step climate, and trigger sensors in simulated mode', async () => {
    auth.value = { ...auth.value, user: null };
    open('/smart-home?sample');
    expect(fetchHomeState).not.toHaveBeenCalled();

    const detail = screen.getByRole('region', { name: 'Selected room' });
    expect(within(detail).getByRole('heading', { name: 'Living / Office' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Sleep' }));
    expect(screen.getByRole('heading', { level: 1, name: /Lights off/ })).toBeVisible();

    const officeSwitch = within(detail).getByRole('switch', { name: 'Office Light' });
    fireEvent.click(officeSwitch);
    expect(screen.getByRole('heading', { level: 1, name: /One light on/ })).toBeVisible();

    fireEvent.click(within(detail).getByRole('button', { name: 'Increase Living PTAC target' }));
    expect(within(detail).getByText('63°')).toBeVisible();

    fireEvent.click(within(detail).getByRole('button', { name: 'Test leak' }));
    expect(screen.getByRole('heading', { level: 1, name: /Water detected/ })).toBeVisible();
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

  it('opens the inline layout editor, imports pasted v2 JSON, adds furniture, and saves locally', async () => {
    auth.value = { ...auth.value, user: null };
    open('/smart-home?sample');

    fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }));
    expect(screen.getByRole('region', { name: 'Apartment layout editor' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Paste JSON' }));
    const box = screen.getByLabelText('Floor plan JSON');
    fireEvent.change(box, {
      target: {
        value: JSON.stringify({
          version: 2,
          rooms: [
            { id: 'bedroom', name: 'Primary Bed', x: 0, y: 0, w: 40, h: 70, windows: ['north'] },
            { id: 'living_room', name: 'Main Living', x: 40, y: 0, w: 60, h: 70, windows: ['north'] },
          ],
        }),
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply JSON' }));
    expect(screen.getByText(/Imported 2 rooms/)).toBeVisible();

    fireEvent.click(screen.getByRole('radio', { name: 'Furniture' }));
    fireEvent.click(screen.getByRole('button', { name: 'Kitchen island' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rotate 90°' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save layout' }));

    expect(await screen.findByRole('button', { name: /Primary Bed/ })).toBeVisible();
    expect(window.localStorage.getItem(LAYOUT_STORAGE_KEY)).toContain('Primary Bed');
    expect(updateHomeProfile).not.toHaveBeenCalled();
  });
});
