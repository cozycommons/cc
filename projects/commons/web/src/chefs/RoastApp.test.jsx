import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RoastApp, { forgetPlans, queryOf } from './RoastApp.jsx';
import ChefsRoutes from './ChefsRoutes.jsx';

vi.mock('../components/SiteHeader.jsx', () => ({ default: () => null }));
vi.mock('../api.js', () => ({ getUrl: () => 'https://api.test' }));
const identity = vi.hoisted(() => ({ current: { status: 'signed-out', user: null } }));
vi.mock('../components/commonsIdentity.js', () => ({
  useCommonsIdentity: () => identity.current,
  commonsSupabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 'token' } } }) } }),
}));

const trace = [
  { min: 0, phase: 'oven', core: 4, surface: 4 }, { min: 30, phase: 'oven', core: 30, surface: 62 },
  { min: 60, phase: 'oven', core: 41, surface: 68 }, { min: 61, phase: 'sear', core: 41.5, surface: 98 },
  { min: 80, phase: 'rest', core: 54.6, surface: 50 },
];
const row = (oven_c, minutes, extra = {}) => ({ method: 'reverse_sear', oven_c, minutes, pull_c: 41, peak_c: 54.6,
  carryover_c: 13.6, peak_after_min: 18, overcooked_mm: 6, gray_mm: 3.2, reached: true, ...extra });
const PLAN = {
  ...row(121, 60), sweep: [row(93, 110), row(121, 60), row(149, 40)], trace,
  profile: [{ depth_mm: 0, peak_c: 98 }, { depth_mm: 10, peak_c: 58 }, { depth_mm: 25, peak_c: 54.6 }],
  steak: { width_mm: 100, length_mm: 130, h: 35 },
};
const TUNED = { h: 42, default_h: 35, h_se_pct: 4, h_on_bound: false, rms_c: 0.6, default_rms_c: 2.1, cooks: 1, readings: 3 };

function stubApi(account = []) {
  const fetch = vi.fn(async (url, init) => {
    if (url.includes('/chefs/cooks')) {
      if (init?.method === 'PUT') return { ok: true, status: 204 };
      return { ok: true, status: 200, json: async () => account.filter((c) => url.endsWith(c.equipment)) };
    }
    return { ok: true, status: 200, json: async () => (url.includes('/tune') ? TUNED : PLAN) };
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const tap = (name) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });

describe('Oven roast', () => {
  afterEach(() => {
    vi.unstubAllGlobals(); vi.useRealTimers(); forgetPlans(); localStorage.clear();
    identity.current = { status: 'signed-out', user: null };
  });

  it('rechecks a stalled core, handles a failed update and leaves oven tuning alone', async () => {
    const fetch = stubApi();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 27, 18, 0));
    await act(async () => { render(<RoastApp />); });
    await tap('Start cook');
    const alarm = new URL(screen.getByRole('link', { name: 'Set alarms in my calendar' }).href).searchParams;
    expect(Number(alarm.get('at'))).toBeCloseTo(PLAN.minutes, 1);
    expect(alarm.get('what')).toMatch(/^The meat is probably at \d+°F/);
    const log = async (minute) => {
      vi.setSystemTime(new Date(2026, 10, 27, 18, minute));
      await tap('Log this reading');
    };
    await log(0);
    await log(5);
    await tap('The center reads, °F +5');
    await log(10);
    expect(screen.getByText(/Original plan for pull/)).toHaveTextContent('7:00 PM');
    const forecasts = () => fetch.mock.calls.filter(([url]) => url.endsWith('/roast/forecast'));
    expect(forecasts()).toHaveLength(1);
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({
      fallback: false, fit_quality: { status: 'updated' }, pull_minutes: 55, prediction_interval: { remaining_minutes: [35, 45] },
    }) });
    await tap('The center reads, °F +5');
    await log(15);
    expect(screen.getByText(/Probe estimate/)).toHaveTextContent('6:55 PM. Estimated range 6:50 PM to 7:00 PM');
    expect(JSON.parse(forecasts()[1][1].body).curve).toEqual([[0, 4], [30, 30], [60, 41]]);
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ fallback: true, fit_quality: { status: 'off_track' } }) });
    await log(16);
    expect(forecasts()).toHaveLength(3);
    const samples = JSON.parse(forecasts()[2][1].body).readings;
    expect(samples.at(-1)).toEqual([16, samples.at(-2)[1]]);
    expect(screen.getByRole('alert')).toHaveTextContent('Not heating as planned');
    expect(screen.queryByText(/Estimated range/)).toBeNull();
    fetch.mockRejectedValueOnce(new Error('Busy'));
    await tap('The center reads, °F +5');
    await log(20);
    expect(screen.getByText(/Original plan for pull/)).toHaveTextContent('7:00 PM');
    expect(forecasts()).toHaveLength(4);
    expect(localStorage.getItem('chefs.roast.oven')).toBeNull();
    await tap('End without saving');
  });

  it('asks for the oven in °C and the weight in grams', () => {
    const q = new URLSearchParams(queryOf({ method: 'roast', shape: 'cylinder', mm: 127, lb: 6, target: 54.5,
      ovenF: 325, fan: true, start: 4 }, 41.5));
    expect(q.has('alpha')).toBe(false);
    expect(Object.fromEntries(q)).toMatchObject({ method: 'roast', shape: 'cylinder', thickness_mm: '127',
      oven_c: '163', weight_g: '2722', fan: 'true', h: '41.5' });
  });

  it('says when to pull and what the rest does, beside the other ovens', async () => {
    stubApi();
    await act(async () => { render(<RoastApp />); });
    expect(screen.getByText('Pull it out at').nextSibling).toHaveTextContent('106°F');
    expect(screen.getByText(/the center climbs 24°F/)).toBeInTheDocument();
    expect(screen.getByText(/USDA minimum of 325°F/)).toBeInTheDocument();
    expect(screen.queryByText('Personalized')).toBeNull();
    fireEvent.click(screen.getByText('Why this works'));
    expect(screen.getByText(/minute of searing per side/)).toBeVisible();
    expect(screen.getByText(/Sear hard/)).toBeInTheDocument();
    expect(screen.getAllByRole('row')).toHaveLength(3); // no time for the 300°F oven
  });

  it('gives an oven it can’t time a temperature to pull at, but no time and no alarm', async () => {
    stubApi();
    localStorage.setItem('chefs.roast', JSON.stringify({ method: 'roast', shape: 'cylinder', mm: 140, lb: 7, ovenF: 325 }));
    await act(async () => { render(<RoastApp />); });
    const plan = screen.getByRole('region', { name: 'Plan' });
    expect(screen.getByText('Pull it out at').nextSibling).toHaveTextContent('106°F');
    expect(plan).toHaveTextContent('Watch the thermometer, not the clock');
    expect(plan).not.toHaveTextContent(/\d+ (min|h)\b.* in\b|after about/);
    expect(screen.queryByRole('table')).toBeNull();
    await tap('Start cook');
    expect(screen.queryByRole('link', { name: 'Set alarms in my calendar' })).toBeNull();
    await tap('Log this reading');
    expect(screen.queryByText(/Original plan for pull/)).toBeNull();
    await tap('End without saving');
  });

  it('warns when the center stays cold for over four hours', async () => {
    const slow = { ...PLAN, trace: [...trace.slice(0, 2), { min: 270, phase: 'oven', core: 50, surface: 68 }, { min: 300, phase: 'rest', core: 54.5, surface: 50 }] };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => slow })));
    await act(async () => { render(<RoastApp />); });
    expect(screen.getByRole('alert')).toHaveTextContent('about 5.0 hours');
  });

  it.each([undefined, 1.1])('keeps an oven fitted at %s paired with its original diffusivity without cooks', async (alpha) => {
    localStorage.setItem('sousvide.calibration', JSON.stringify({ alpha: 1.6 }));
    localStorage.setItem('chefs.roast.oven', JSON.stringify({ still: { ...TUNED, base: 35, alpha } }));
    const fetch = stubApi();
    await act(async () => { render(<RoastApp />); });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toContain(`h=42&alpha=${alpha ?? 1.2}`);
    await tap('Start cook');
    expect(JSON.parse(localStorage.getItem('chefs.roast.cook')).forecast.alpha).toBe(alpha ?? 1.2);
    await tap('End without saving');
  });

  it('uses the legacy pair until the saved cooks have been refitted', async () => {
    localStorage.setItem('sousvide.calibration', JSON.stringify({ alpha: 1.6 }));
    localStorage.setItem('chefs.roast.oven', JSON.stringify({ still: { ...TUNED, h: 24, base: 35 } }));
    const form = { shape: 'slab', mm: 51, lb: 1.3, ovenF: 250, fan: false, start: 4 };
    localStorage.setItem('chefs.roast.cooks', JSON.stringify([{ form, readings: [[10, 12], [20, 21], [30, 30]] }]));
    const fetch = stubApi();
    let finish;
    fetch.mockImplementationOnce(async () => ({ ok: true, json: async () => PLAN }))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => { render(<RoastApp />); });
    expect(fetch.mock.calls[0][0]).toContain('h=24&alpha=1.2');
    expect(JSON.parse(fetch.mock.calls[1][1].body).alpha).toBe(1.6);
    await act(async () => finish({ ok: true, json: async () => TUNED }));
    expect(fetch.mock.calls.at(-1)[0]).toContain('h=42&alpha=1.6');
    expect(JSON.parse(localStorage.getItem('chefs.roast.oven')).still).toMatchObject({ h: 42, alpha: 1.6 });
    localStorage.setItem('sousvide.calibration', JSON.stringify({ alpha: 1.4 }));
    await act(async () => window.dispatchEvent(new StorageEvent('storage', { key: 'sousvide.calibration' })));
    expect(JSON.parse(fetch.mock.calls.at(-2)[1].body).alpha).toBe(1.4);
    expect(fetch.mock.calls.at(-1)[0]).toContain('h=42&alpha=1.4');
  });

  it('uses saved diffusivity for planning and tuning the oven', async () => {
    localStorage.setItem('sousvide.calibration', JSON.stringify({ alpha: 1.34 }));
    const fetch = stubApi();
    await act(async () => { render(<RoastApp />); });
    expect(screen.getByRole('region', { name: 'Plan' })).toBeInTheDocument();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-28T18:00:00Z'));
    await tap('Start cook');
    expect(screen.getByRole('region', { name: 'Cooking' })).toBeInTheDocument();
    for (const minute of [10, 25, 40]) {
      vi.setSystemTime(new Date(Date.UTC(2026, 10, 28, 18, minute)));
      await tap('Log this reading');
    }
    await tap('Pulled it: save 3 readings');
    const [, init] = fetch.mock.calls.find(([url]) => url.includes('/chefs/roast/tune'));
    const body = JSON.parse(init.body);
    expect(body.fan).toBe(false);
    expect(body.alpha).toBe(1.34);
    expect(fetch.mock.calls[0][0]).toContain('alpha=1.34');
    expect(body.cooks[0].readings.map(([m]) => m)).toEqual([10, 25, 40]);
    expect(await screen.findByText(/Tuned to this oven from 1 cook/)).toHaveTextContent('20% faster');
    expect(await screen.findByText('Personalized')).toBeInTheDocument();
    expect(fetch.mock.calls.at(-1)[0]).toContain('h=42');
  });

  it('merges this browser’s cooks with the account’s on sign-in and refits the oven', async () => {
    const form = { method: 'reverse_sear', shape: 'slab', mm: 51, lb: 1.3, target: 54.5, ovenF: 250, fan: false, start: 4 };
    // A cook saved here before accounts, so without an id.
    localStorage.setItem('chefs.roast.cooks', JSON.stringify([{ form, startedAt: Date.UTC(2026, 10, 20), readings: [[10, 12], [20, 21], [30, 30]] }]));
    const fromLaptop = { id: '7d3c1b5e-0000-4000-8000-000000000001', technique: 'roast', equipment: 'oven:still',
      started_at: '2026-11-25T18:00:00Z', setup: form, readings: [[10, 11], [20, 19], [30, 28]] };
    const fetch = stubApi([fromLaptop]);
    identity.current = { status: 'signed-in', user: { id: 'alice' } };
    await act(async () => { render(<RoastApp />); });

    const put = fetch.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(put[0]).toMatch(/\/chefs\/cooks\/[0-9a-f-]{36}$/);
    expect(JSON.parse(put[1].body)).toMatchObject({ technique: 'roast', equipment: 'oven:still', started_at: '2026-11-20T00:00:00.000Z' });
    expect(put[1].headers.Authorization).toBe('Bearer token');
    const [, tune] = fetch.mock.calls.find(([url]) => url.includes('/chefs/roast/tune'));
    expect(JSON.parse(tune.body).cooks.map((c) => c.readings[0][1])).toEqual([12, 11]);
    expect(await screen.findByText(/Tuned to this oven/)).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('chefs.roast.cooks'))).toHaveLength(2);
  });

  it('links to the evidence behind both planners', async () => {
    render(<MemoryRouter initialEntries={['/chefs']}>
      <Routes><Route path="/chefs/*" element={<ChefsRoutes />} /></Routes>
    </MemoryRouter>);
    expect(screen.getByRole('link', { name: /Oven roast/ })).toHaveAttribute('href', '/chefs/roast');
    await act(async () => fireEvent.click(screen.getByRole('link', { name: 'Science & Sources' })));
    expect(await screen.findByRole('heading', { name: 'Science & Sources' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'comparison table' })).toHaveAttribute('href', expect.stringContaining('validation.md#'));
    expect(screen.getByRole('link', { name: 'USDA home guidance' })).toHaveAttribute('href', expect.stringContaining('ask.fsis.usda.gov'));
  });
});
