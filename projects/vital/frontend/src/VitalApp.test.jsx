import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VitalApp, { newYorkNow, quietestAhead, verdict } from './VitalApp.jsx';

const friday = Array(24).fill(50);
friday.splice(19, 5, 210, 155, 92, 31, 14);
const week = {
  from: '2025-11-06', to: '2026-11-06', samples: 13542,
  hours: Array.from({ length: 7 }, () => friday),
};
const report = { people: 191, at: '2026-11-06T20:05:00-05:00', typical: 155 };

function mockApi(live = () => Response.json(report)) {
  const fetch = vi.fn(async url => {
    if (url === '/api/vital/now') return live();
    if (url === '/api/vital/week') return Response.json(week);
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const click = element => act(async () => element.click());

describe('VITAL', () => {
  let host;
  let root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const mount = root => act(async () => root.render(<VitalApp />));

  it('reads weekday and hour from the API timestamp', () => {
    expect(newYorkNow('2026-11-06T20:05:00-05:00')).toEqual({ day: 4, hour: 20 });
    expect(newYorkNow('2026-11-09T07:59:00-05:00')).toEqual({ day: 0, hour: 7 });
  });

  it('compares with the typical hour when the gym has at least ten people', () => {
    expect([verdict(191, 155), verdict(160, 155), verdict(100, 155), verdict(3, 1)])
      .toEqual(['Busier than usual', 'About usual', 'Quieter than usual', null]);
  });

  it('suggests the quietest remaining open hour when it beats the current count', () => {
    expect(quietestAhead(friday, 20, 191)).toEqual({ hour: 22, people: 31 });
    expect(quietestAhead(friday, 20, 20)).toBeNull();
    expect(quietestAhead(friday, 23, 191)).toBeNull();
  });

  it('shows the live count against the typical hour', async () => {
    mockApi();
    await mount(root);
    expect(host.querySelector('.vt-live__count').textContent).toBe('191 people now');
    expect(host.textContent).toContain('Busier than usual');
    expect(host.textContent).toContain('Typical Fri 8 PM: 155');
    expect(host.textContent).toContain('Quietest later today: 10 PM, about 31');
    expect(host.querySelector('time').textContent).toBe('Updated 8:05 PM ET');
    expect(host.querySelector('[role="tab"][aria-selected="true"]').getAttribute('aria-label')).toBe('Friday');
    expect(host.querySelector('.vt-now line')).toBeTruthy();
  });

  it('refreshes on demand and coalesces presses while pending', async () => {
    const next = Promise.withResolvers();
    const live = vi.fn().mockImplementationOnce(() => Response.json(report)).mockReturnValue(next.promise);
    mockApi(live);
    await mount(root);
    const button = host.querySelector('.vt-refresh');
    await click(button);
    expect(button.getAttribute('aria-busy')).toBe('true');
    await click(button);
    expect(live).toHaveBeenCalledTimes(2);
    await act(async () => next.resolve(Response.json({ ...report, people: 0 })));
    expect(button.getAttribute('aria-busy')).toBeNull();
    expect(host.querySelector('.vt-live__count').textContent).toBe('0 people now');
  });

  it('keeps tabs, heatmap rows and the hourly table interactive when live counts are unavailable', async () => {
    mockApi(() => Response.json({ detail: 'The VITAL headcount is unavailable right now.' }, { status: 503 }));
    await mount(root);
    expect(host.querySelector('[role="alert"]').textContent).toBe('The VITAL headcount is unavailable right now.');
    expect(host.querySelectorAll('.vt-week__cell')).toHaveLength(126);
    const monday = host.querySelector('[role="tab"][aria-label="Monday"]');
    await click(monday);
    expect(monday.getAttribute('aria-selected')).toBe('true');
    expect(host.querySelector('svg[aria-label="Typical people by hour on Monday"]')).toBeTruthy();
    await click(host.querySelector('.vt-week__cell[title^="Tue "]'));
    const tuesday = host.querySelector('[role="tab"][aria-label="Tuesday"]');
    expect(tuesday.getAttribute('aria-selected')).toBe('true');
    const trigger = host.querySelector('.vt-hourly__trigger');
    expect(trigger.textContent).toBe('Tuesday by hour');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelectorAll('.vt-table tbody tr')).toHaveLength(18);
    await click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps the previous count clearly labeled after a failed refresh', async () => {
    const live = vi.fn().mockImplementationOnce(() => Response.json(report))
      .mockImplementation(() => new Response(null, { status: 503 }));
    mockApi(live);
    await mount(root);
    await click(host.querySelector('.vt-refresh'));
    expect(host.querySelector('.vt-live__count').textContent).toBe('191 people last reported');
    expect(host.querySelector('time').textContent).toBe('Updated 8:05 PM ET');
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
    expect(host.querySelector('.vt-now')).toBeNull();
  });

  it('announces loading, an initial outage, recovery, and a refreshed count in the same live region', async () => {
    const initial = Promise.withResolvers();
    mockApi(vi.fn()
      .mockReturnValueOnce(initial.promise)
      .mockImplementationOnce(() => Response.json(report))
      .mockImplementationOnce(() => Response.json({ ...report, people: 0, at: '2026-11-06T20:06:00-05:00' })));
    await mount(root);
    const section = host.querySelector('.vt-live');
    const status = section.querySelector('.vt-sr-only[role="status"][aria-live="polite"][aria-atomic="true"]');
    expect(section.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(status.textContent).toBe('Counting…');

    await act(async () => initial.resolve(new Response(null, { status: 503 })));
    expect(section.querySelector('[role="status"]')).toBe(status);
    expect(status.textContent).toBe('Live count unavailable.');
    expect(section.querySelector('[role="alert"]')).toBeTruthy();

    const refresh = section.querySelector('.vt-refresh');
    await click(refresh);
    expect(section.querySelector('[role="status"]')).toBe(status);
    expect(status.textContent).toBe('Live count restored. 191 people now. Updated 8:05 PM ET. Busier than usual.');
    expect(section.querySelector('[role="alert"]')).toBeNull();

    await click(refresh);
    expect(section.querySelector('[role="status"]')).toBe(status);
    expect(status.textContent).toBe('0 people now. Updated 8:06 PM ET. Quieter than usual.');
  });

  it('shows the corresponding hourly value when a chart bar receives keyboard focus', async () => {
    mockApi();
    await mount(root);
    const bar = host.querySelector('svg [aria-label="10 PM: 31"]');
    await act(async () => bar.focus());
    expect(host.querySelector('.vt-chart__readout').textContent).toBe('10 PM typically 31');
  });

  it('polls only when visible and refreshes on visibility return once the cache interval elapses', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const live = vi.fn(() => Response.json(report));
    mockApi(live);
    await mount(root);
    const notify = () => act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await notify();
    expect(live).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue('hidden');
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(live).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue('visible');
    await notify();
    expect(live).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(live).toHaveBeenCalledTimes(3);
  });

  it('schedules another automatic refresh after a request outlasts the polling interval', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const slow = Promise.withResolvers();
    const live = vi.fn(() => Response.json(report)).mockReturnValueOnce(slow.promise);
    mockApi(live);
    await mount(root);
    await act(async () => vi.advanceTimersByTimeAsync(65_000));
    expect(live).toHaveBeenCalledTimes(1);

    await act(async () => slow.resolve(Response.json(report)));
    await act(async () => vi.advanceTimersByTimeAsync(59_999));
    expect(live).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(live).toHaveBeenCalledTimes(2);
  });
});
