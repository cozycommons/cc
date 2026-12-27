import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HeroPick from './HeroPick.jsx';
import StationHours, { habit, impact, typicalWeek, usualWait } from './StationHours.jsx';
import { classicCue, OddsPill } from './StationParts.jsx';
import StationSheet from './StationSheet.jsx';

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

const at = (over) => ({
  station: 'Broadway & Morris St', station_id: 'a', lat: 40.7, lng: -74, how: 'here', travel_min: 0, walk_min: 0, walk_back_min: 0,
  bikes: 0, ebikes: 0, open_docks: 20, docks_disabled: 0, reported_s: 60, status: 'empty', chance: 0, wait_min: 25,
  expected_min: 25, verdict: { tone: 'skip', text: '' }, ...over,
});
const there = (over) => at({ station: 'State St', station_id: 'b', how: 'walk', travel_min: 4, walk_min: 4, bikes: 8, status: 'available',
  chance: 0.9, wait_min: 10, expected_min: 5, verdict: { tone: 'go', text: '' }, ...over });

// 24 hours at `quiet` an hour each way, except the hours given as {hour: rate}.
const hourly = (busy = {}, quiet = 1) => Array.from({ length: 24 }, (_, h) => busy[h] ?? quiet);
const NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const SCENARIOS = [['clear', 'Clear', 1.067], ['drizzle', 'Drizzle', 0.785], ['rain', 'Rain', 0.426], ['heavy_rain', 'Heavy rain', 0.26],
  ['freezing', 'Below 32°F', 0.817], ['snow', 'Snow, above 32°F', 0.634], ['freezing_snow', 'Snow, below 32°F', 0.17], ['after_snow', 'Snow on ground', 0.585],
].map(([key, label, factor]) => ({ key, label, factor, pct: Math.round(factor * 100), wait_multiplier: Number((1 / factor).toFixed(2)) }));

// A station whose Mondays drain at 8 AM, Fridays at 6 PM, and weekends fill at noon.
function hoursBody({ granularity = 'dow', now = { day: 4, hour: 18, holiday: null }, live = null, season } = {}) {
  const weekday = granularity === 'weekday_weekend';
  const day = (d) => {
    if (d >= 5) return { departures: hourly(), arrivals: hourly({ 12: 9 }) };
    if (d === 4 && !weekday) return { departures: hourly({ 18: 8.6 }), arrivals: hourly({ 18: 5 }) };
    return { departures: hourly({ 8: 13 }), arrivals: hourly({ 8: 3 }) };
  };
  const days = NAMES.map((name, d) => ({ day: d, short: name.slice(0, 3), name, group: name, ...day(d) }));
  return { station_id: 'a', granularity, days, now, season, weather: { live, scenarios: SCENARIOS },
    departures: [...days[0].departures, ...days[5].departures], arrivals: [...days[0].arrivals, ...days[5].arrivals] };
}
const serve = (body) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => body })));
const readout = () => document.querySelector('.bk-tod__readout p').textContent;
const LIVE_RAIN = { label: 'Rain', factor: 0.426, note: 'Rain.', sky: 'rain', temp_c: 12, precip_mm: 1, snow_cm: 0, unusual: true };

// Friday, 6:30 PM in New York.
const FRIDAY = new Date('2026-07-17T22:30:00Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(FRIDAY);
  serve(hoursBody());
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function sheet(here, others, best, props = {}) {
  render(<StationSheet need="bike" result={{ need: 'bike', station: here, options: [here, ...others], best, conditions: props.conditions }}
    onClose={() => {}} onSelectStation={() => {}} onPlan={() => {}} onStartHere={() => {}} {...props} />);
  const region = screen.getByRole('region', { name: `At ${here.station}` });
  return { region, pill: region.querySelector('.bk-badge').textContent,
    badges: [...region.querySelectorAll('.bk-decide__label .bk-badge')].map((n) => n.textContent) };
}

describe('best pick', () => {
  it('matches its top edge to its pill', () => {
    render(<HeroPick station={at()} need="bike" onInspect={() => {}} />);
    const card = screen.getByRole('article');
    expect(card.querySelector('.bk-badge').textContent).toBe('Wait');
    expect([card.className, card.querySelector('.bk-badge').className]).toEqual(['bk-hero bk-tone--risky', 'bk-badge bk-tone--risky']);
  });
});

describe('classic cue', () => {
  it.each([[1, 1, 'E-bikes only'], [2, 2, 'E-bikes only'], [3, 2, null], [4, 3, 'Only 1 classic'], [0, 0, null]])(
    '%i bikes, %i electric', (bikes, ebikes, cue) => {
      expect(classicCue({ bikes, ebikes }, 'bike')).toBe(cue);
      expect(classicCue({ bikes, ebikes }, 'ebike')).toBeNull();
    });
});

describe('station sheet', () => {
  it('names the state, not "Wait", when moving on is the advice', () => {
    const move = there();
    const { region, pill, badges } = sheet(at(), [move], move);
    expect(pill).toBe('Empty');
    expect(within(region).getByRole('heading', { name: 'Walk to State St' })).toBeTruthy();
    expect(badges).toEqual(['Faster']);
    // One clear primary: the place it says to go.
    expect(within(region).getByRole('link', { name: 'Directions to State St' }).className).toBe('bk-cta');
    expect(within(region).getByRole('link', { name: 'Directions to Broadway & Morris St' }).className).toContain('bk-cta--quiet');
  });

  it('says "Wait" only when waiting here wins', () => {
    const here = at({ wait_min: 4, expected_min: 4 });
    const { pill, badges } = sheet(here, [there({ expected_min: 9 })], here);
    expect(pill).toBe('Wait');
    expect(screen.getByRole('heading', { name: 'Wait here, about 4 min' })).toBeTruthy();
    expect(badges).toEqual(['Faster']);
  });

  it.each([
    ['closed', 'Closed', { status: 'closed', chance: null, wait_min: null, expected_min: null }],
    ['unknown', 'Not reporting', { status: 'unknown', chance: null, wait_min: null, expected_min: null, verdict: { tone: 'unknown' } }],
    ['empty', 'Empty', { wait_min: null, expected_min: 60 }],
  ])('awards no "Faster" against a %s station', (_, label, over) => {
    const move = there();
    const { region, pill, badges } = sheet(at(over), [move], move);
    expect(pill).toBe(label);
    expect(badges).toEqual([]);
    expect(region.querySelectorAll('.bk-decide__total')[1].textContent).toBe('—');
    expect(region.textContent).not.toContain('60 min');
  });

  it('invents no hour-long wait when nothing nearby refills', () => {
    const here = at({ wait_min: null, expected_min: 60 });
    const { region, pill, badges } = sheet(here, [], here);
    expect([pill, badges]).toEqual(['Empty', []]);
    expect(within(region).getByRole('heading', { name: 'No bike nearby soon' })).toBeTruthy();
    expect(within(region).getByText('Rarely any at this hour')).toBeTruthy();
    expect(region.textContent).not.toContain('60 min');
  });

  it('calls a better bet "Safer" only when it is, and "Faster" when it is just that', () => {
    const here = at({ status: 'available', bikes: 1, chance: 0.5, expected_min: 14, walk_min: 6, verdict: { tone: 'risky' } });
    sheet(here, [], here, { arrival: here, nearBest: there({ chance: 0.5, expected_min: 8 }) });
    expect(screen.getByRole('heading', { name: 'Faster: State St' })).toBeTruthy();
    expect(screen.queryByText(/Safer/)).toBeNull();
  });

  it('leads with directions to a stocked station, and keeps the weather in view', () => {
    const here = at({ status: 'available', bikes: 9, ebikes: 8, chance: 1, expected_min: 0, verdict: { tone: 'go' } });
    const { region } = sheet(here, [], here, { conditions: { note: 'Heavy rain, 12°C: refills are slower.', alerts: [] } });
    expect(within(region).getByRole('link', { name: 'Directions to Broadway & Morris St' }).className).toBe('bk-cta');
    expect(within(region).getByRole('button', { name: 'Typical hours' })).toBeTruthy();
    expect(within(region).getByText('Heavy rain, 12°C · slower refills')).toBeTruthy();
    expect(within(region).getByText('Only 1 classic')).toBeTruthy();
  });
});

describe('station sheet order', () => {
  const lines = (region) => ['.bk-action-row', '.bk-pin-slots', '.bk-alts', '.bk-sheet__hours']
    .map((selector) => region.querySelector(selector)).sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1)).map((n) => n.classList[0]);
  const others = [there(), there({ station: 'Pine St', station_id: 'c', expected_min: 8 })];

  it.each([['empty', {}], ['closed', { status: 'closed', chance: null, wait_min: null, expected_min: null }],
    ['unknown', { status: 'unknown', chance: null, wait_min: null, expected_min: null, verdict: { tone: 'unknown' } }],
  ])('puts every other way out before the averages at an %s station', (_, over) => {
    const { region } = sheet(at(over), others, others[0], { onSavePlace: () => {} });
    expect(lines(region)).toEqual(['bk-action-row', 'bk-pin-slots', 'bk-alts', 'bk-sheet__hours']);
    expect(region.querySelector('.bk-alts').open).toBe(true);
    expect(within(region).getByText('Other options (1)')).toBeTruthy();
  });

  it('keeps Home and Work by the trip buttons, and alternatives last, at a stocked one', () => {
    const here = at({ status: 'available', bikes: 9, chance: 1, expected_min: 0, verdict: { tone: 'go' } });
    const { region } = sheet(here, others, here, { onSavePlace: () => {} });
    expect(lines(region)).toEqual(['bk-action-row', 'bk-pin-slots', 'bk-sheet__hours', 'bk-alts']);
    expect(region.querySelector('.bk-alts').open).toBe(false);
  });
});

describe('best pick', () => {
  it('shows a dash instead of a made-up total', () => {
    render(<HeroPick station={at({ wait_min: null, expected_min: 63, walk_min: 3 })} need="bike" onInspect={() => {}} />);
    expect(document.querySelector('.bk-hero__time').textContent).toBe('—3 min walk, wait unknown');
    expect(screen.getByText('Rarely any at this hour')).toBeTruthy();
  });

  it('warns with the icon as well as the words', () => {
    const icon = (p) => {
      const { container, unmount } = render(<OddsPill p={p} />);
      const name = container.querySelector('svg').getAttribute('class');
      unmount();
      return name;
    };
    expect(icon(0.95)).toContain('shield-check');
    expect(icon(0.5)).toContain('triangle-alert');
    expect(icon(0.1)).toContain('triangle-alert');
    expect(icon(null)).not.toMatch(/shield|triangle/);
  });
});

describe('inline typical hours and weather', () => {
  const stocked = at({ status: 'available', bikes: 9, chance: 1, expected_min: 0, verdict: { tone: 'go' } });

  it('shows days, hours, the week and weather inside the station card, opened on now', async () => {
    const onExplore = vi.fn();
    const { region } = sheet(stocked, [], stocked, { onExplore });
    const card = within(region);
    const tabs = await card.findAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(card.getByRole('tab', { name: 'Friday, today' }).getAttribute('aria-selected')).toBe('true');
    for (const name of ['Typical by hour', 'Typical week', 'Weather impact']) expect(card.getByRole('heading', { name })).toBeTruthy();
    expect([...region.querySelectorAll('.bk-tod__label')].map((n) => n.textContent)).toEqual(['Night', 'Morning', 'Afternoon', 'Evening']);
    expect(readout()).toBe('Fri 6 PM · nowLoses 3.6/hr · 5.0 in, 8.6 outIf empty: ~12 min · If full: ~7 min');
    expect(region.querySelectorAll('.bk-tod__bar.is-now')).toHaveLength(1);
    expect(region.querySelectorAll('.bk-week__cell')).toHaveLength(7 * 24);
    expect(onExplore).not.toHaveBeenCalled();
    fireEvent.click(card.getByRole('button', { name: 'Citywide Explore' }));
    expect(onExplore).toHaveBeenCalledWith(expect.objectContaining({ station: 'a' }));
  });

  it('jumps to the hours without leaving the card', async () => {
    const onShowHours = vi.fn();
    const { region } = sheet(stocked, [], stocked, { onShowHours });
    fireEvent.click(within(region).getByRole('button', { name: 'Typical hours' }));
    expect(onShowHours).toHaveBeenCalled();
    expect(document.activeElement).toBe(within(region).getByRole('region', { name: 'Typical hours and weather' }));
  });

  it('steps through the hours by button and key, and comes back to now', async () => {
    render(<StationHours station="a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Previous hour' }));
    expect(readout()).toContain('Fri 5 PMBalanced');
    fireEvent.click(screen.getByRole('button', { name: 'Next hour' }));
    expect(readout()).toContain('Fri 6 PM · now');
    const chart = screen.getByRole('slider', { name: 'Hour of Friday' });
    fireEvent.keyDown(chart, { key: 'End' });
    expect(chart.getAttribute('aria-valuetext')).toBe('11 PM');
    expect(screen.getByRole('button', { name: 'Next hour' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: 'Monday' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to now' }));
    expect(readout()).toContain('Fri 6 PM · now');
    expect(screen.queryByRole('button', { name: 'Back to now' })).toBeNull();
  });

  it('tells Monday, Friday and Saturday apart by tab and by heatmap', async () => {
    render(<StationHours station="a" />);
    expect(await screen.findByText('Usually loses bikes 6 PM–7 PM (about 4 bikes).')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Monday' }));
    expect(screen.getByText('Usually loses bikes 8 AM–9 AM (about 10 bikes).')).toBeTruthy();
    expect(readout()).toContain('Mon 6 PMBalanced');
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'End' });
    expect(screen.getByRole('tab', { name: 'Sunday' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Show Saturday by hour' }));
    expect(screen.getByText('Usually gains bikes 12 PM–1 PM (about 8 bikes).')).toBeTruthy();
    fireEvent.click(screen.getByTitle('Mon 8 AM: loses 10.0/hr'));
    expect(readout()).toContain('Mon 8 AMLoses 10.0/hr');
    expect(screen.queryByText(/same|share one average/)).toBeNull();
  });

  it('says so when the model cannot tell Monday from Friday', async () => {
    serve(hoursBody({ granularity: 'weekday_weekend' }));
    const { unmount } = render(<StationHours station="a" />);
    expect(await screen.findByText('No averages by day for this station yet: Mon–Fri share one, and Sat–Sun another.')).toBeTruthy();
    const usual = document.querySelector('.bk-hours__habit').textContent;
    fireEvent.click(screen.getByRole('tab', { name: 'Monday' }));
    expect(document.querySelector('.bk-hours__habit').textContent).toBe(usual);
    unmount();
    serve(hoursBody({ granularity: 'fri_split' }));
    render(<StationHours station="a" />);
    expect(await screen.findByText(/Mon–Thu share one average. Friday has its own/)).toBeTruthy();
  });

  it('scales this station by the weather picked, at any hour', async () => {
    render(<StationHours station="a" />);
    const pick = async (name) => fireEvent.click(await screen.findByRole('button', { name }));
    await pick('Rain 43%');
    expect(readout()).toBe('Fri 6 PM · nowLoses 1.5/hr · 2.1 in, 3.7 outIf empty: ~28 min · If full: ~16 min');
    const said = () => document.querySelector('.bk-wx__impact').textContent;
    expect(said()).toBe('Rain cuts trips to 43% of normal, so refill waits take ~2.3× as long. '
      + 'Here around 6 PM, the wait for a bike when it is empty goes from ~12 min to ~28 min.');
    expect(screen.getByText('Normal weather')).toBeTruthy();
    // The headline and the chart's heading say what the bars do.
    expect(screen.getByText('Usually loses bikes 6 PM–7 PM (about 2 bikes).')).toBeTruthy();
    expect(document.querySelector('.bk-hours__badge').textContent).toBe('Rain · 43% of trips');
    expect(screen.getByText('Citywide weather effect applied across all hours.').closest('details')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Monday' }));
    fireEvent.click(screen.getByTitle('Mon 8 AM: loses 4.3/hr'));
    expect(readout()).toContain('Mon 8 AMLoses 4.3/hr');
    await pick('Heavy rain 26%');
    expect(readout()).toContain('Loses 2.6/hr');
    await pick('Snow, above 32°F 63%');
    expect(said()).toContain('Snow above 32°F cuts trips to 63% of normal');
    await pick('Typical 100%');
    expect(document.querySelector('.bk-hours__badge')).toBeNull();
    expect(readout()).toContain('Loses 10.0/hr');
    // Every condition side by side, one tap away.
    const all = screen.getByText('How weather affects Citi Bike').closest('details');
    expect([...all.querySelectorAll('tbody tr')].map((r) => r.textContent)).toEqual(['Clear107%0.9×', 'Drizzle79%1.3×', 'Rain43%2.3×',
      'Heavy rain26%3.8×', 'Below 32°F82%1.2×', 'Snow, above 32°F63%1.6×', 'Snow, below 32°F17%5.9×', 'Snow on ground59%1.7×']);
  });

  it('flags unusual weather now, and offers no live weather it does not have', async () => {
    serve(hoursBody({ live: LIVE_RAIN }));
    const { unmount } = render(<StationHours station="a" />);
    const live = await screen.findByRole('button', { name: 'Live 43%' });
    expect(live.className).toContain('is-unusual');
    expect(screen.getByRole('button', { name: 'Typical 100%' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/^Right now \(rain\) the weather cuts trips to 43% of normal/)).toBeTruthy();
    fireEvent.click(live);
    expect(readout()).toContain('If empty: ~28 min');
    unmount();
    serve(hoursBody());
    render(<StationHours station="a" />);
    expect(await screen.findByRole('button', { name: 'Typical 100%' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Live/ })).toBeNull();
  });

  it('says what weather does to the wait for a dock when a dock is what you need', async () => {
    render(<StationHours station="a" need="dock" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rain 43%' }));
    expect(document.querySelector('.bk-wx__impact').textContent)
      .toContain('Here around 6 PM, the wait for a dock when it is full goes from ~7 min to ~16 min.');
  });

  it('opens a holiday on its own weekend-like day, beside an ordinary Monday', async () => {
    vi.setSystemTime(new Date('2026-09-07T16:30:00Z')); // Labor Day, 12:30 PM
    serve(hoursBody({ now: { day: 0, hour: 12, holiday: 'Labor Day' } }));
    render(<StationHours station="a" />);
    const today = await screen.findByRole('button', { name: 'Today (Labor Day) rides like a weekend' });
    expect(today.getAttribute('aria-pressed')).toBe('true');
    expect(readout()).toContain('Today 12 PM · nowGains 8.0/hr');
    expect(screen.getAllByRole('tab').map((t) => t.getAttribute('aria-selected'))).toEqual(Array(7).fill('false'));
    fireEvent.click(screen.getByRole('tab', { name: 'Monday' }));
    expect(screen.getByText('Usually loses bikes 8 AM–9 AM (about 10 bikes).')).toBeTruthy();
    expect(readout()).toContain('Mon 12 PMBalanced');
    fireEvent.click(screen.getByRole('tab', { name: 'Friday' }));
    expect(screen.getByText('Usually loses bikes 6 PM–7 PM (about 4 bikes).')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to now' }));
    expect([today.getAttribute('aria-pressed'), readout().slice(0, 17)]).toEqual(['true', 'Today 12 PM · now']);
  });

  it('never calls a day quiet that its own totals show moving', () => {
    const day = (into, out = Array(24).fill(0)) => ({ into, out });
    // Under one bike in any hour, yet three over the morning.
    const slow = day(hourly({ 6: 0.5, 7: 0.5, 8: 0.5, 9: 0.5, 10: 0.5, 11: 0.5 }, 0));
    expect(habit(slow)).toBe('Usually gains bikes 6 AM–12 PM (about 3 bikes).');
    expect(habit(slow, 0.3)).toBe('Usually gains bikes 6 AM–12 PM (about 1 bike).');
    // No run of hours reaches a bike, but the evening adds up to one.
    const patchy = day(hourly({ 18: 0.4, 20: 0.4, 22: 0.4 }, 0), hourly({ 19: 0.1, 21: 0.1 }, 0));
    expect(habit(patchy)).toBe('Usually gains about 1 bike in the evening.');
    expect(habit(day(hourly({}, 0.02)))).toBe('Quiet station: changes by under 1 bike an hour.');
    expect(habit(day(hourly({}, 20), hourly({}, 20)))).toBe('As many bikes come as go: changes by under 1 bike an hour.');
    expect([usualWait(0), usualWait(0.05), usualWait(0.05, 'rarely opens')]).toEqual(['no usual wait', 'rarely refills', 'rarely opens']);
  });

  it('scales to the month, as live waits do, and never makes up a wait', () => {
    const week = typicalWeek(hoursBody({ season: { month: 'December', factor: 0.5 } }));
    expect([week[0].out[8], week[4].into[18]]).toEqual([6.5, 2.5]);
    expect(week).toHaveLength(8);
    expect(impact({ key: 'x', label: 'Fog', factor: 1 })).toBe('Fog leaves trips at about 100% of normal, so waits barely change.');
  });

  it('says there is no history yet instead of offering a retry', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({ detail: 'No trip history for that station.' }) })));
    render(<StationHours station="new" />);
    expect(await screen.findByText('No trip history for this station yet.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('typical hours', () => {
  // Fake timers all through, so the clock can be walked past the hour.
  const walk = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
  const open = async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FRIDAY);
    render(<StationHours station="a" />);
    await walk(0);
  };

  it('goes by the clock in New York, not by when the hours were asked for', async () => {
    serve(hoursBody({ now: { day: 2, hour: 3, holiday: null }, live: LIVE_RAIN }));
    await open();
    expect(readout()).toContain('Fri 6 PM · now');
    await walk(60 * 60000);
    expect(readout()).toContain('Fri 7 PM · now');
    expect(fetch).toHaveBeenCalledTimes(2);
    await walk(5 * 60 * 60000);
    expect(readout()).toContain('Sat 12 AM · now');
    expect(screen.getByRole('tab', { name: 'Saturday, today' }).getAttribute('aria-selected')).toBe('true');
  });

  it('keeps the averages and drops the live weather when an hourly refresh fails', async () => {
    serve(hoursBody({ live: LIVE_RAIN }));
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Live 43%' }));
    expect(document.querySelector('.bk-hours__badge').textContent).toBe('Live: rain · 43% of trips');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
    await walk(60 * 60000);
    // The weather it was showing is gone, and nothing breaks for it.
    expect(readout()).toBe('Fri 7 PM · nowBalanced · 1.0 in, 1.0 outIf empty: ~60 min · If full: ~60 min');
    expect(screen.queryByRole('button', { name: /^Live/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Typical 100%' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/Live weather did not refresh/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    serve(hoursBody({ live: LIVE_RAIN }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await walk(0);
    expect(screen.getByRole('button', { name: 'Live 43%' })).toBeTruthy();
    expect(screen.queryByText(/Live weather did not refresh/)).toBeNull();
  });

  it('ends a holiday at midnight even if the refresh fails', async () => {
    serve(hoursBody({ now: { day: 4, hour: 18, holiday: 'Independence Day' } }));
    await open();
    expect(readout()).toContain('Today 6 PM · now');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
    await walk(6 * 60 * 60000);
    expect(readout()).toContain('Sat 12 AM · now');
    expect(screen.queryByText(/Independence Day/)).toBeNull();
  });

  it('offers a retry when the hours do not load', async () => {
    let up = false;
    vi.stubGlobal('fetch', vi.fn(async () => (up
      ? { ok: true, status: 200, json: async () => ({ departures: Array(48).fill(2), arrivals: Array(48).fill(2) }) }
      : { ok: false, status: 503, json: async () => ({}) })));
    render(<StationHours station="a" weekend={0} hour={8} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load');
    up = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('As many bikes come as go: changes by under 1 bike an hour.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
