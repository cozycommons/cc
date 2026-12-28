import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SmartHomeSimulator from './SmartHomeSimulator';

const mockUseCozyAuth = vi.fn();
vi.mock('../auth/useCozyAuth', () => ({
  useCozyAuth: () => mockUseCozyAuth(),
}));

const mockFetchHomeState = vi.fn();
const mockRotateHomeToken = vi.fn();
const mockRevokeHomeToken = vi.fn();
const mockUpdateHomeProfile = vi.fn();
const mockResetHomeApiCache = vi.fn();

vi.mock('./smartHomeApi', () => ({
  fetchHomeState: (...args) => mockFetchHomeState(...args),
  rotateHomeToken: (...args) => mockRotateHomeToken(...args),
  revokeHomeToken: (...args) => mockRevokeHomeToken(...args),
  updateHomeProfile: (...args) => mockUpdateHomeProfile(...args),
  resetHomeApiCache: (...args) => mockResetHomeApiCache(...args),
}));

vi.mock('../components/ui/agent.js', () => ({
  registerPageAgent: () => () => {},
}));

function renderApp(initialEntries = ['/smart-home/simulator?mode=live']) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <SmartHomeSimulator />
    </MemoryRouter>,
  );
}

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
const withToken = {
  ...initial,
  profile: { ...initial.profile, has_ingest_token: true, ingest_token_prefix: 'cch_test_sec' },
};
const signedIn = (more) => ({
  loading: false, user: { id: 'u1', email: 'matthew@example.com' }, supabase: {}, signIn: vi.fn(), ...more,
});

describe('SmartHomeSimulator', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });
  afterEach(() => vi.useRealTimers());

  it('requires Google sign-in in live mode and offers local 3D sandbox', () => {
    const signIn = vi.fn();
    mockUseCozyAuth.mockReturnValue({ loading: false, user: null, supabase: {}, signIn });
    renderApp();
    fireEvent.click(screen.getByRole('button', { name: /sign in with google/i }));
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(mockFetchHomeState).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /open 3d sandbox/i }));
    expect(screen.getByText('NYC 1-Bed Sandbox')).toBeTruthy();
    expect(mockFetchHomeState).not.toHaveBeenCalled();
  });

  it('drives scenes, interactive device tiles, local voice commands, scrubber, and undoable layout edits', () => {
    mockUseCozyAuth.mockReturnValue({ loading: false, user: null, supabase: {}, signIn: vi.fn() });
    renderApp(['/smart-home/simulator']);

    expect(screen.getByText('NYC 1-Bed Sandbox')).toBeTruthy();

    // Toggle Kitchen Sink Leak via tactile Quick Controls tile
    const quickControls = screen.getByRole('region', { name: /quick controls/i });
    fireEvent.click(within(quickControls).getByRole('button', { name: /kitchen sink leak/i }));
    expect(screen.getByText('1 active')).toBeTruthy();

    // Run scene button (Movie)
    fireEvent.click(screen.getByRole('button', { name: /^movie$/i }));
    expect(screen.getByText(/movie scene/i)).toBeTruthy();

    // Run local voice command
    const input = screen.getByLabelText(/local voice command/i);
    fireEvent.change(input, { target: { value: 'Set bedroom to 65' } });
    fireEvent.click(screen.getByRole('button', { name: /run voice/i }));
    expect(screen.getByText(/set bedroom ptac to 65/i)).toBeTruthy();

    // Scrub timeline
    const slider = screen.getByLabelText(/latest|history/i);
    fireEvent.change(slider, { target: { value: '0' } });
    expect(screen.getByRole('button', { name: /jump to latest/i })).toBeTruthy();

    // Edit layout: add room, undo, save
    fireEvent.click(screen.getByRole('button', { name: /edit layout/i }));
    fireEvent.click(screen.getByRole('button', { name: /add room/i }));
    expect(screen.getByDisplayValue('New Room')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^undo$/i }));
    expect(screen.queryByDisplayValue('New Room')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /save layout/i }));
  });

  it('renders live apartment layout, device inspector, layout editor, and token rotation/revoke', async () => {
    mockUseCozyAuth.mockReturnValue(signedIn());
    mockFetchHomeState.mockResolvedValueOnce(initial).mockResolvedValue(withToken);
    mockUpdateHomeProfile.mockResolvedValue(initial);
    mockRotateHomeToken.mockResolvedValue({ token: 'cch_test_secret_token_12345', token_prefix: 'cch_test_sec' });
    mockRevokeHomeToken.mockResolvedValue(null);

    renderApp();
    await waitFor(() => expect(screen.getByText('My Apartment')).toBeTruthy());
    expect(screen.getByText('4 / 23')).toBeTruthy();

    // Select pin on 2D fallback in jsdom
    fireEvent.pointerDown(screen.getByRole('button', { name: /Office Light: on \(live\)/i }));
    expect(screen.getByRole('region', { name: /selected device/i })).toBeTruthy();

    // Enter layout edit mode, add a room, and save
    fireEvent.click(screen.getByRole('button', { name: /edit layout/i }));
    fireEvent.click(screen.getByRole('button', { name: /add room/i }));
    fireEvent.click(screen.getByRole('button', { name: /save layout/i }));
    await waitFor(() => expect(mockUpdateHomeProfile).toHaveBeenCalledTimes(1));

    // Mint ingest token
    fireEvent.click(screen.getByRole('button', { name: /generate token/i }));
    await waitFor(() => expect(screen.getByText('cch_test_secret_token_12345')).toBeTruthy());

    // Inline confirmation for destructive token revoke
    fireEvent.click(screen.getByRole('button', { name: /revoke token/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm revoke/i }));
    await waitFor(() => expect(mockRevokeHomeToken).toHaveBeenCalledTimes(1));
  });

  it('asks before replacing a working key', async () => {
    mockUseCozyAuth.mockReturnValue(signedIn());
    mockFetchHomeState.mockResolvedValue(withToken);
    mockRotateHomeToken.mockResolvedValue({ token: 'cch_replacement', token_prefix: 'cch_replacem' });
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate token' }));
    expect(mockRotateHomeToken).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Confirm rotate' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Rotate token' }));
    const confirm = screen.getByRole('button', { name: 'Confirm rotate' });
    expect(confirm).toHaveAttribute('data-agent-confirm', 'true');
    fireEvent.click(confirm);
    expect(await screen.findByText('cch_replacement')).toBeTruthy();
    expect(mockRotateHomeToken).toHaveBeenCalledOnce();
    expect(mockRevokeHomeToken).not.toHaveBeenCalled();
  });

  it('cannot replace a key before the home has loaded', async () => {
    mockUseCozyAuth.mockReturnValue(signedIn());
    mockFetchHomeState.mockRejectedValue(new Error('Offline'));
    renderApp();
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    expect(screen.getByRole('button', { name: 'Generate token' })).toBeDisabled();
  });

  it('clears the home, the shown key and open edits when the account is refused', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const refreshIdentity = vi.fn();
    mockUseCozyAuth.mockReturnValue(signedIn({ refreshIdentity }));
    mockFetchHomeState.mockResolvedValue(withToken);
    mockRotateHomeToken.mockResolvedValue({ token: 'cch_shown_once', token_prefix: 'cch_shown_on' });
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate token' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rotate' }));
    expect(await screen.findByText('cch_shown_once')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /edit layout/i }));

    let answerSlow;
    mockFetchHomeState.mockReturnValueOnce(new Promise((resolve) => { answerSlow = resolve; }))
      .mockRejectedValueOnce(Object.assign(new Error('Your account changed.'), { accountChanged: true }));
    // A poll is still waiting when the refresh is refused.
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Your account changed.');
    const cleared = () => {
      for (const text of ['cch_shown_once', 'My Apartment', 'Office Light']) expect(screen.queryByText(text)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Save layout' })).toBeNull();
    };
    cleared();
    expect(refreshIdentity).toHaveBeenCalledOnce();
    await act(async () => answerSlow(withToken));
    cleared();
  });

  it('keeps the home and the shown key through an ordinary failure', async () => {
    const refreshIdentity = vi.fn();
    mockUseCozyAuth.mockReturnValue(signedIn({ refreshIdentity }));
    mockFetchHomeState.mockResolvedValueOnce(initial).mockResolvedValueOnce(withToken).mockRejectedValue(new Error('Offline'));
    mockRotateHomeToken.mockResolvedValue({ token: 'cch_shown_once', token_prefix: 'cch_shown_on' });
    renderApp();
    await screen.findByText('My Apartment');
    fireEvent.click(screen.getByRole('button', { name: 'Generate token' }));
    expect(await screen.findByText('cch_shown_once')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    expect(screen.getByText('cch_shown_once')).toBeTruthy();
    expect(screen.getByText('My Apartment')).toBeTruthy();
    expect(refreshIdentity).not.toHaveBeenCalled();
  });
});
