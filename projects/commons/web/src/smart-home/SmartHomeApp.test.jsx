import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SmartHomeApp from './SmartHomeApp';

const mockUseCozyAuth = vi.fn();
vi.mock('../auth/useCozyAuth', () => ({
  useCozyAuth: () => mockUseCozyAuth(),
}));

const mockFetchHomeState = vi.fn();
const mockRotateHomeToken = vi.fn();
const mockRevokeHomeToken = vi.fn();
const mockUpdateHomeProfile = vi.fn();

vi.mock('./smartHomeApi', () => ({
  fetchHomeState: (...args) => mockFetchHomeState(...args),
  rotateHomeToken: (...args) => mockRotateHomeToken(...args),
  revokeHomeToken: (...args) => mockRevokeHomeToken(...args),
  updateHomeProfile: (...args) => mockUpdateHomeProfile(...args),
}));

describe('SmartHomeApp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requires Google sign-in when unauthenticated', () => {
    const signIn = vi.fn();
    mockUseCozyAuth.mockReturnValue({ loading: false, user: null, supabase: {}, signIn });
    render(<SmartHomeApp />);
    fireEvent.click(screen.getByRole('button', { name: /sign in with google/i }));
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(mockFetchHomeState).not.toHaveBeenCalled();
  });

  it('renders self-contained apartment layout, device pins, layout editor, and token rotation', async () => {
    mockUseCozyAuth.mockReturnValue({
      loading: false,
      user: { id: 'u1', email: 'matthew@example.com' },
      supabase: {},
      signIn: vi.fn(),
    });
    const initial = {
      profile: {
        id: 'h1',
        name: 'My Apartment',
        layout: {
          rooms: [
            { id: 'living_room', name: 'Living / Office', x: 4, y: 6, w: 46, h: 88 },
            { id: 'bedroom', name: 'Bedroom', x: 52, y: 6, w: 44, h: 88 },
          ],
        },
        device_pins: {},
        has_ingest_token: false,
        ingest_token_prefix: null,
      },
      snapshot: {
        source_mode: 'simulated',
        received_at: '2026-12-24T08:00:00Z',
        summary: {
          home_mode: 'Home',
          anyone_home: true,
          guest_mode: false,
          outdoor_temp_f: 32,
          living_room_temp_f: 70.1,
          bedroom_temp_f: 68.4,
          co2_ppm: 640,
          pm25_ugm3: 5.2,
          humidity_pct: 41,
          active_leaks: 0,
          vacuum_state: 'docked',
          hardware_live: 4,
          hardware_total: 23,
          energy: { savings_pct: 42.5, saved_kwh: 18.2, saved_usd: 6.19 },
        },
        devices: [
          {
            entity_id: 'switch.office_light',
            name: 'Office Light',
            room: 'living_room',
            category: 'plug',
            state: 'on',
            hardware_status: 'live',
            x_pct: 22,
            y_pct: 30,
            attributes: {},
          },
        ],
        history: [
          { ts: '2026-12-24T07:00:00Z', outdoor_temp_f: 31, living_room_temp_f: 69.5, bedroom_temp_f: 68, co2_ppm: 600, humidity_pct: 40, pm25_ugm3: 5 },
          { ts: '2026-12-24T08:00:00Z', outdoor_temp_f: 32, living_room_temp_f: 70.1, bedroom_temp_f: 68.4, co2_ppm: 640, humidity_pct: 41, pm25_ugm3: 5.2 },
        ],
        events: [{ ts: '2026-12-24T08:00:00Z', title: 'Office Light ON', severity: 'info' }],
      },
    };
    mockFetchHomeState.mockResolvedValue(initial);
    mockUpdateHomeProfile.mockResolvedValue(initial);
    mockRotateHomeToken.mockResolvedValue({ token: 'cch_test_secret_token_12345', token_prefix: 'cch_test_sec' });

    render(<SmartHomeApp />);
    await waitFor(() => expect(screen.getByText('My Apartment')).toBeTruthy());
    expect(screen.getByText('4 / 23')).toBeTruthy();

    // Select a pin
    fireEvent.pointerDown(screen.getByRole('button', { name: /Office Light: on \(live\)/i }));
    expect(screen.getByRole('region', { name: /selected device/i })).toBeTruthy();

    // Enter layout edit mode, add a room, and save
    fireEvent.click(screen.getByRole('button', { name: /edit layout/i }));
    fireEvent.click(screen.getByRole('button', { name: /\+ room/i }));
    fireEvent.click(screen.getByRole('button', { name: /save layout/i }));
    await waitFor(() => expect(mockUpdateHomeProfile).toHaveBeenCalledTimes(1));

    // Mint ingest token
    fireEvent.click(screen.getByRole('button', { name: /generate token/i }));
    await waitFor(() => expect(screen.getByText('cch_test_secret_token_12345')).toBeTruthy());
  });
});
