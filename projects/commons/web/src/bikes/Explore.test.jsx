import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Explore from './Explore.jsx';

const rates = (weekday17, weekend17) => {
  const r = Array(48).fill(50);
  r[17] = weekday17;
  r[24 + 17] = weekend17;
  return r;
};
const DATA = {
  window: ['2025-11', '2026-10'],
  stations: {
    id: ['6230.04', '7932.01'],
    name: ['W 33 St & 7 Ave', 'E 134 St & Willis Ave'],
    lat: [40.7502, 40.8102], lng: [-73.9916, -73.9235],
    rates: [rates(12000, 3000), rates(4, 4)],
  },
  history: { month: ['2025-12', '2026-01', '2026-02'], nyc: [1000000, 900000, 1200000], jc: [50000, 40000, 60000] },
};

describe('explore', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('ranks docks for the chosen hour and day type, and opens a station', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-15T21:30:00Z')); // a Wednesday, 5:30 PM in New York
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => DATA })));
    render(<Explore />);

    const table = await screen.findByRole('table', { name: 'Busiest docks at 5 PM' });
    const first = within(table).getAllByRole('row')[1];
    expect(first.textContent).toBe('W 33 St & 7 Ave120.030 s');

    fireEvent.click(screen.getByRole('tab', { name: 'Weekend' }));
    expect(within(table).getAllByRole('row')[1].textContent).toBe('W 33 St & 7 Ave30.02 min');

    fireEvent.change(screen.getByRole('slider', { name: 'Hour of day' }), { target: { value: '3' } });
    expect(screen.getByRole('table', { name: 'Busiest docks at 3 AM' })).toBeTruthy();

    fireEvent.click(within(table).getByRole('button', { name: 'E 134 St & Willis Ave' }));
    // Only the name is announced, not the panel's 168 heatmap cells.
    const heading = screen.getByRole('heading', { name: 'E 134 St & Willis Ave' });
    expect(heading.getAttribute('aria-live')).toBe('polite');
    expect(heading.parentElement.closest('[aria-live]')).toBeNull();
    // One wait, at this month's pace, not a yearly one beside it.
    expect(screen.queryByText(/a dock usually opens/)).toBeNull();
    expect(screen.getByText('3.3M trips since 2025-12.')).toBeTruthy();
  });

  it('opens on New York\'s hour and day, wherever the device is', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-19T03:30:00Z')); // Sunday in London, 11:30 PM Saturday in New York
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => DATA })));
    const { unmount } = render(<Explore />);
    expect(await screen.findByRole('table', { name: 'Busiest docks at 11 PM' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Weekend' }).getAttribute('aria-selected')).toBe('true');
    unmount();
    vi.setSystemTime(new Date('2026-07-20T03:30:00Z')); // already Monday in London
    render(<Explore />);
    await screen.findByRole('table', { name: 'Busiest docks at 11 PM' });
    expect(screen.getByRole('tab', { name: 'Weekend' }).getAttribute('aria-selected')).toBe('true');
  });

  it('opens on one station with its usual hours, and says so when they are missing', async () => {
    const hours = { departures: Array(48).fill(2), arrivals: Array(48).fill(2) };
    hours.arrivals[17] = 12;
    vi.stubGlobal('fetch', vi.fn(async (url) => ({
      ok: !url.includes('7932.01'), status: 200, json: async () => (url.includes('/hours') ? hours : DATA),
    })));
    const onBack = vi.fn();
    const { unmount } = render(<Explore initialStation="6230.04" onBack={onBack} />);
    expect(await screen.findByRole('heading', { name: 'W 33 St & 7 Ave' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Weekday' }));
    expect(await screen.findByText('Usually gains bikes 5 PM–6 PM (about 10 bikes).')).toBeTruthy();
    // The day tabs and Explore's own controls stay in step, both ways.
    fireEvent.click(screen.getByRole('tab', { name: /^Saturday/ }));
    expect(screen.getByRole('tab', { name: 'Weekend' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Weekday' }));
    expect(screen.getByRole('tab', { name: /^Saturday/ }).getAttribute('aria-selected')).toBe('false');
    fireEvent.change(screen.getByRole('slider', { name: 'Hour of day' }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next hour' }));
    expect(screen.getByRole('slider', { name: 'Hour of day' }).value).toBe('4');
    fireEvent.click(screen.getByRole('button', { name: /Back to map/ }));
    expect(onBack).toHaveBeenCalled();
    unmount();
    render(<Explore initialStation="7932.01" />);
    expect(await screen.findByRole('heading', { name: 'E 134 St & Willis Ave' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(document.querySelector('.bk-hours')).toBeNull();
  });
});
