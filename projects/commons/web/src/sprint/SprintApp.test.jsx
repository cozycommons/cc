import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import SprintApp from './SprintApp.jsx';
import { planStart, loadSettings } from './starter.js';
import { sound, unlockSound } from './sound.js';
import { drawRace } from './trackScene.js';

vi.mock('../components/SiteHeader.jsx', () => ({ default: () => <header /> }));
vi.mock('./sound.js', () => ({
  unlockSound: vi.fn(),
  sound: { say: vi.fn(), gun: vi.fn(), hush: vi.fn() },
}));

const cancelGun = vi.fn();
const advance = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
const press = async (name) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.clearAllMocks();
  localStorage.clear();
  unlockSound.mockResolvedValue(true);
  sound.gun.mockImplementation((delay) => ({ at: performance.now() + delay * 1000, cancel: cancelGun }));
  render(<MemoryRouter><SprintApp /></MemoryRouter>);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it('keeps every wait inside its range', () => {
  for (const [hold, low, high] of [['steady', 2, 2], ['race', 1.5, 2.5], ['tricky', 1, 4]]) {
    expect(planStart({ ready: 5, hold }, () => 0).set).toBe(low);
    expect(planStart({ ready: 5, hold }, () => 1).set).toBe(high);
  }
});

it('ignores damaged saved settings', () => {
  localStorage.setItem('cozy-sprint', '{"ready":-1,"hold":"toString"}');
  expect(loadSettings()).toEqual({ ready: 10, hold: 'race' });
});

it('calls the start in order and times the run from the gun', async () => {
  await press('Start');
  expect(screen.getByRole('status')).toHaveTextContent('Get to the line');
  await advance(10_000);
  expect(sound.say).toHaveBeenLastCalledWith('On your marks');
  await advance(7_500);
  expect(sound.say).toHaveBeenLastCalledWith('Set');
  expect(sound.gun).toHaveBeenCalledWith(2);
  await advance(1_990);
  expect(screen.getByRole('status')).toHaveTextContent('Set');
  await advance(20);
  expect(screen.getByRole('status')).toHaveTextContent('Go');
  await advance(12_000);
  await press('Stop');
  expect(screen.getByText(/^12\.0\d$/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Race again' })).toBeInTheDocument();
  await press('Change the start');
  expect(screen.getByRole('radio', { name: 'Race, 1.5 to 2.5s' })).toBeChecked();
});

it('silences a queued gun on cancel', async () => {
  await press('Start');
  await advance(18_000);
  await press('Cancel');
  expect(cancelGun).toHaveBeenCalledOnce();
  await advance(10_000);
  expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
});

it('cancels when the phone hides the page', async () => {
  await press('Start');
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(screen.getByRole('alert')).toHaveTextContent('page was hidden');
  await advance(60_000);
  expect(sound.say).not.toHaveBeenCalled();
});

it('reports blocked sound', async () => {
  unlockSound.mockResolvedValue(false);
  await press('Start');
  expect(screen.getByRole('alert')).toHaveTextContent('Sound is blocked');
});

it('draws every phase, in motion and as a still', () => {
  for (const phase of ['idle', 'ready', 'marks', 'set', 'go', 'done']) {
    for (const since of [0, 3, 40, 99]) {
      const calls = [];
      drawRace((...args) => calls.push(args), { phase, tick: since, since, winner: 'steak' });
      expect(calls.length).toBeGreaterThan(1000);
      expect(calls.filter((args) => !args.slice(0, 4).every(Number.isFinite) || !args[4])).toEqual([]);
    }
  }
});
