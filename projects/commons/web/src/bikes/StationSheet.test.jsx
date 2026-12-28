import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HeroPick from './HeroPick.jsx';
import StationHours, { flowOf, habit, impact, outlook, typicalWeek, usualWait, waitLine, waits, weatherChoices } from './StationHours.jsx';
import { arrivalOdds, classicCue, OddsPill } from './StationParts.jsx';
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
const bars = () => [...document.querySelectorAll('.bk-tod__bar')];
const barTop = (h) => Number(/Q[\d.]+ ([\d.]+)/.exec(bars()[h].getAttribute('d'))[1]);
const said = () => document.querySelector('.bk-wx__impact').textContent;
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
  render(<StationSheet need="bike" result={{ need: props.need ?? 'bike', station: here, options: [here, ...others], best, conditions: props.conditions }}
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
    expect(screen.getByRole('heading', { name: 'Wait here for a bike, about 4 min' })).toBeTruthy();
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

describe('station sheet while parking', () => {
  const kicker = (region) => region.querySelector('.bk-hero__kicker').textContent;
  const full = { status: 'full', open_docks: 0, bikes: 20 };

  it.each([['bike', 'GoTake a bike hereReported just now', ['Classic', 'E-bikes']], ['ebike', 'GoTake an e-bike hereReported just now', ['E-bikes']],
    ['dock', 'GoDock hereReported just now', ['Docks']]])('says what the card is for: %s', (need, line, counts) => {
    const here = at({ status: 'available', bikes: 9, ebikes: 8, chance: 1, expected_min: 0, verdict: { tone: 'go' } });
    const { region } = sheet(here, [], here, { need });
    expect(kicker(region)).toBe(line);
    expect([...region.querySelectorAll('.bk-stat.is-active span')].map((n) => n.textContent)).toEqual(counts);
    // Paying e-bike rates is no worry for someone with a bike to leave.
    expect(within(region).queryAllByText('Only 1 classic')).toHaveLength(need === 'bike' ? 1 : 0);
  });

  it('sends a parker on, or keeps them waiting for a dock', () => {
    const move = there({ how: 'ride', walk_back_min: 3, open_docks: 9 });
    const { region, pill } = sheet(at(full), [move], move, { need: 'dock' });
    expect([pill, kicker(region)]).toEqual(['Full', 'FullParkingReported just now']);
    expect(within(region).getByRole('heading', { name: 'Ride to State St' })).toBeTruthy();
    cleanup();
    const here = at({ ...full, wait_min: 4, expected_min: 4 });
    const waiting = sheet(here, [there({ expected_min: 9 })], here, { need: 'dock' }).region;
    expect(within(waiting).getByRole('heading', { name: 'Wait here for a dock, about 4 min' })).toBeTruthy();
    expect(within(waiting).getByText('Next dock in about 4 min')).toBeTruthy();
  });
});

describe('parking in words', () => {
  const dock = (over) => there({ station: 'State St', how: undefined, travel_min: undefined, distance_m: 76, walk_min: 1.3, open_docks: 9, bikes: 3, expected_min: 1.3, ...over });
  const time = () => document.querySelector('.bk-hero__time').textContent;
  const go = (name) => new URL(screen.getByRole('link', { name }).href).searchParams.get('travelmode');

  it.each([
    ['a distance from the saddle', {}, true, '250 ftaway'],
    ['miles when it is far', { distance_m: 330 }, true, '0.2 miaway'],
    ['the wait when it is full', { status: 'full', open_docks: 0, wait_min: 5, expected_min: 5 }, true, '~5 minwait, 250 ft away'],
    ['no made-up wait', { status: 'full', open_docks: 0, wait_min: null, expected_min: 60 }, true, '—250 ft away, wait unknown'],
    ['the walk left at a destination', {}, false, '1 minwalk from dock'],
    ['that walk and a wait', { expected_min: 4 }, false, '4 min1 min walk from dock + likely wait'],
  ])('gives %s', (_, over, fromYou, text) => {
    render(<HeroPick station={dock(over)} need="dock" fromYou={fromYou} onInspect={() => {}} />);
    expect(time()).toBe(text);
    expect(go('Directions')).toBe('bicycling');
  });

  it('still walks you to a bike', () => {
    render(<HeroPick station={dock()} need="bike" fromYou onInspect={() => {}} />);
    expect([time(), go('Directions')]).toEqual(['1 minwalk', 'walking']);
  });

  it.each([
    [true, ['Better betSafer250 ftState StHigh chance', 'This station500 ft1 open dock'], '500 ft away'],
    [false, ['Better betSafer1 minState St1 min walk from dockHigh chance', 'This station~3 min2 min walk from dock'], '2 min walk from dock'],
  ])('compares docks to ride to, never to walk to (from you: %s)', (fromYou, sides, way) => {
    const here = at({ status: 'available', open_docks: 1, chance: 0.5, distance_m: 150, walk_min: 2.4, expected_min: 3, verdict: { tone: 'risky' } });
    const { region } = sheet(here, [], here, { need: 'dock', arrival: here, nearBest: dock({ chance: 1 }), fromYou });
    const said = [...region.querySelectorAll('.bk-decide__side')].map((n) => n.textContent);
    sides.forEach((side, i) => expect(said[i].startsWith(side), said[i]).toBe(true));
    expect([go('Directions to State St'), go('Directions to Broadway & Morris St')]).toEqual(['bicycling', 'bicycling']);
    expect(within(region).getByText(`${way} · ~50% chance of a dock`)).toBeTruthy();
    expect(region.textContent).not.toMatch(/Walk \d/);
  });

  it('never shows legs that add up to more than the total', () => {
    const move = there({ how: 'ride', travel_min: 0.4, walk_back_min: 0.9, expected_min: 1.3, open_docks: 9 });
    const far = there({ station: 'Pine St', station_id: 'c', how: 'ride', travel_min: 1.6, walk_back_min: 1.6, expected_min: 3.2, open_docks: 9 });
    const { region } = sheet(at({ status: 'full', open_docks: 0 }), [move, far], move, { need: 'dock' });
    const side = region.querySelector('.bk-decide__side').textContent;
    expect(side).toContain('1 min totalRide <1 min → State St+1 min walk back');
    expect(within(region).getByText(/^Ride 1 min, walk 2 min back/)).toBeTruthy();
    expect(go('Directions to State St')).toBe('bicycling');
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
    expect(readout()).toBe('Fri 6 PM (now) · ~12 min if empty14 rides/hr · draining (5 in, 9 out)');
    expect(region.querySelectorAll('.bk-tod__now')).toHaveLength(1);
    expect(bars().map((n) => n.classList[1]).filter((flow) => flow !== 'is-steady')).toEqual(['is-draining']);
    expect([...region.querySelectorAll('.bk-tod__legend li')].map((n) => n.textContent)).toEqual(['Steady', 'Filling', 'Draining']);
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
    expect(readout()).toBe('Fri 5 PM · ~60 min if empty2 rides/hr · steady (1 in, 1 out)');
    fireEvent.click(screen.getByRole('button', { name: 'Next hour' }));
    expect(readout()).toContain('6 PM (now)');
    const chart = screen.getByRole('slider', { name: 'Hour of Friday' });
    fireEvent.keyDown(chart, { key: 'End' });
    expect(chart.getAttribute('aria-valuetext')).toBe('Fri 11 PM, 2 rides/hr, steady (1 in, 1 out), ~60 min if empty');
    expect(screen.getByRole('button', { name: 'Next hour' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: 'Monday' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to now' }));
    expect(readout()).toContain('6 PM (now)');
    expect(screen.queryByRole('button', { name: 'Back to now' })).toBeNull();
  });

  it('tells Monday, Friday and Saturday apart by tab and by heatmap', async () => {
    render(<StationHours station="a" />);
    expect(await screen.findByText('Busiest 6–7 PM (~14 rides/hr) · drains evenings')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Monday' }));
    expect(screen.getByText('Busiest 8–9 AM (~16 rides/hr) · drains mornings')).toBeTruthy();
    expect(readout()).toContain('Mon 6 PM · ~60 min if empty');
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'End' });
    expect(screen.getByRole('tab', { name: 'Sunday' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Show Saturday by hour' }));
    expect(screen.getByText('Busiest 12–1 PM (~10 rides/hr) · fills afternoons')).toBeTruthy();
    fireEvent.click(screen.getByTitle('Mon 8 AM: 16 rides/hr, draining'));
    expect(readout()).toContain('16 rides/hr · draining (3 in, 13 out)');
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
    expect((await screen.findByRole('group', { name: 'Preview weather' })).textContent).toBe('NormalRainHeavy<32°FSnow');
    expect(said()).toBe('Normal conditionsRain cuts rides by ~57% (~2.3× waits), snow by ~37–83%.');
    const normal = barTop(18);
    await pick('Rain');
    expect(readout()).toBe('Fri 6 PM (now) · ~28m if empty · ~16m if full5.8 rides/hr · draining (2.1 in, 3.7 out)');
    expect(said()).toBe('Rain · 57% fewer rides (~2.3× waits)Fri 6 PM: ~28 min if empty (vs ~12 min normal)');
    // The bar drops on the same scale, in the same color, in front of the normal one.
    expect(barTop(18)).toBeGreaterThan(normal);
    expect(bars()[18].classList).toContain('is-draining');
    expect(document.querySelectorAll('.bk-tod__usual')).toHaveLength(24);
    expect(screen.getByText('Normal weather')).toBeTruthy();
    expect(document.querySelector('.bk-hours__badge').textContent).toBe('Rain · −57%');
    // The summary is still a normal day's, so it says so beside the smaller numbers below it.
    expect(document.querySelector('.bk-hours__habit').textContent).toBe('Busiest 6–7 PM (normally ~14 rides/hr) · drains evenings');
    expect(screen.getByText(/Weather effects are citywide/).closest('details')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Monday' }));
    fireEvent.click(screen.getByTitle('Mon 8 AM: 6.8 rides/hr, draining'));
    expect(readout()).toContain('6.8 rides/hr');
    await pick('Heavy rain');
    expect(said()).toContain('Heavy rain · 74% fewer rides (~3.8× waits)');
    await pick('Snow below 32°F');
    expect(said()).toContain('Snow below 32°F · 83% fewer rides (~5.9× waits)');
    await pick('Normal');
    expect(document.querySelector('.bk-hours__badge')).toBeNull();
    expect(document.querySelector('.bk-hours__habit').textContent).toBe('Busiest 8–9 AM (~16 rides/hr) · drains mornings');
    expect(document.querySelector('.bk-tod__usual')).toBeNull();
    expect(readout()).toContain('16 rides/hr');
    // Every condition side by side, one tap away.
    const all = screen.getByText('All weather conditions').closest('details');
    expect([...all.querySelectorAll('tbody tr')].map((r) => r.textContent)).toEqual(['Clear+7%0.9×', 'Drizzle−21%1.3×', 'Rain−57%2.3×',
      'Heavy rain−74%3.8×', 'Below 32°F−18%1.2×', 'Snow, above 32°F−37%1.6×', 'Snow, below 32°F−83%5.9×', 'Snow on ground−41%1.7×']);
  });

  it('flags unusual weather now, and offers no live weather it does not have', async () => {
    serve(hoursBody({ live: LIVE_RAIN }));
    const { unmount } = render(<StationHours station="a" />);
    const live = await screen.findByRole('button', { name: 'Live' });
    expect(live.className).toContain('is-live');
    expect(screen.getByRole('button', { name: 'Normal' }).getAttribute('aria-pressed')).toBe('true');
    expect(said()).toBe('Now: rain · 57% fewer rides (~2.3× waits)Tap Live to see it on the chart.');
    fireEvent.click(live);
    expect(readout()).toContain('~28m if empty');
    unmount();
    // Ordinary weather now is not worth a second button beside Normal.
    serve(hoursBody({ live: { ...LIVE_RAIN, label: 'Clear', factor: 1.03, unusual: false } }));
    render(<StationHours station="a" />);
    expect(await screen.findByRole('button', { name: 'Normal' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Live/ })).toBeNull();
  });

  it('says what it is like in New York now on an ordinary day', async () => {
    serve(hoursBody({ live: { ...LIVE_RAIN, label: 'Clear', factor: 1.03, unusual: false, temp_f: 54, summary: 'Clear' } }));
    render(<StationHours station="a" />);
    expect((await screen.findByRole('group', { name: 'Preview weather' })).textContent).toBe('NormalRainHeavy<32°FSnow');
    expect(said()).toBe('Now in NYC: 54°F, Clear · normal ride volumeRain cuts rides by ~57% (~2.3× waits), snow by ~37–83%.');
    fireEvent.click(screen.getByRole('button', { name: 'Rain' }));
    expect(said()).toContain('Rain · 57% fewer rides');
  });

  it('says what weather does to the wait for a dock when a dock is what you need', async () => {
    render(<StationHours station="a" need="dock" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rain' }));
    expect(said()).toContain('Fri 6 PM: ~16 min if full (vs ~7 min normal)');
  });

  it('says an hour-long figure is a wait', () => {
    expect([waits(0.5, 0.5, 'dock'), waits(0.5, 0.5, 'bike'), waits(6, 6, 'dock')]).toEqual([['~2 hr wait if full'], ['~2 hr wait if empty'], ['~10 min if full']]);
    // Side by side there is only room for the times.
    expect(waitLine(waits(0.5, 0.25))).toBe('~2h if empty · ~4h if full');
  });

  it('opens a holiday on its own weekend-like day, beside an ordinary Monday', async () => {
    vi.setSystemTime(new Date('2026-09-07T16:30:00Z')); // Labor Day, 12:30 PM
    serve(hoursBody({ now: { day: 0, hour: 12, holiday: 'Labor Day' } }));
    render(<StationHours station="a" />);
    const today = await screen.findByRole('button', { name: 'Today (Labor Day) rides like a weekend' });
    expect(today.getAttribute('aria-pressed')).toBe('true');
    expect(readout()).toContain('Today 12 PM (now) · ~7m if empty · ~60m if full10 rides/hr · filling (9 in, 1 out)');
    expect(screen.getAllByRole('tab').map((t) => t.getAttribute('aria-selected'))).toEqual(Array(7).fill('false'));
    fireEvent.click(screen.getByRole('tab', { name: 'Monday' }));
    expect(screen.getByText('Busiest 8–9 AM (~16 rides/hr) · drains mornings')).toBeTruthy();
    expect(readout()).toContain('Mon 12 PM · ~60 min if empty');
    fireEvent.click(screen.getByRole('tab', { name: 'Friday' }));
    expect(screen.getByText('Busiest 6–7 PM (~14 rides/hr) · drains evenings')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to now' }));
    expect([today.getAttribute('aria-pressed'), readout().slice(0, 17)]).toEqual(['true', 'Today 12 PM (now)']);
  });

  it('says when a day is busiest and which way the bikes go', () => {
    const day = (into, out = into) => ({ into, out });
    expect(habit(day(hourly({ 12: 6, 13: 6, 14: 6, 15: 6, 16: 6, 17: 6 })))).toBe('Busiest 12–6 PM (~12 rides/hr) · steady all day');
    expect(habit(day(hourly({ 10: 6, 11: 6, 12: 6 })))).toBe('Busiest 10 AM–1 PM (~12 rides/hr) · steady all day');
    expect(habit(day(hourly({ 18: 12, 19: 12 }), hourly({ 8: 9 })))).toBe('Busiest 6–8 PM (~13 rides/hr) · drains mornings, fills evenings');
    // A trickle back beside a rush out is left unsaid.
    expect(habit(day(hourly({ 18: 3 }), hourly({ 8: 20 })))).toBe('Busiest 8–9 AM (~21 rides/hr) · drains mornings');
    // Nor do two small hours before 7 AM make a morning that drains.
    expect(habit(day(hourly({ 14: 20, 15: 22 }, 5), hourly({ 5: 8, 6: 9, 14: 12, 15: 12 }, 5))))
      .toBe('Busiest 2–4 PM (~34 rides/hr) · drains early mornings, fills afternoons');
    expect(habit(day(hourly({}, 0.5)), 'Sundays')).toBe('Quiet Sundays · under 2 rides/hr');
    expect(habit(day(hourly({}, 0.5)), 'Sundays', true)).toBe('Quiet Sundays · normally under 2 rides/hr');
    expect(habit(day(hourly({}, 0)))).toBe('Quiet today · under 2 rides/hr');
  });

  it('calls an hour filling or draining only when the difference matters', () => {
    // Matthew's station: 5.8 in and 6.3 out is a busy, steady hour, not a loss.
    expect([flowOf(5.8, 6.3), flowOf(1.2, 0), flowOf(30, 27), flowOf(9, 4), flowOf(4, 9)])
      .toEqual(['steady', 'steady', 'steady', 'filling', 'draining']);
  });

  it('never gives a wait without saying when it applies', () => {
    const line = (...hour) => waitLine(waits(...hour));
    expect([line(5.8, 6.3, 'bike'), line(5.8, 6.3, 'dock'), line(5.8, 6.3, 'ebike')])
      .toEqual(['~10 min if empty', '~10 min if full', '~10 min if empty (any bike)']);
    // Each errand gets its own wait; with none picked, both when they are far apart.
    expect([line(10, 4, 'bike'), line(10, 4, 'dock'), line(10, 4, 'ebike'), line(10, 4)])
      .toEqual(['~6 min if empty', '~15 min if full', '~6 min if empty (any bike)', '~6m if empty · ~15m if full']);
    expect([line(0.05, 6, 'bike'), line(0.05, 6, 'dock')]).toEqual(['rarely refills', '~10 min if full']);
    // A dead hour is a long wait, not none.
    expect(['bike', 'ebike', 'dock'].map((need) => line(0, 0, need))).toEqual(['rarely refills', 'rarely refills', 'rarely opens']);
    expect([usualWait(0), usualWait(0.05), usualWait(0.05, 'rarely opens')]).toEqual(['rarely refills', 'rarely refills', 'rarely opens']);
  });

  it('says an e-bike wait is for any bike, beside the number', async () => {
    render(<StationHours station="a" need="ebike" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rain' }));
    expect(readout()).toContain('Fri 6 PM (now) · ~28 min if empty (any bike)');
    expect(said()).toContain('Fri 6 PM: ~28 min for any bike if empty (vs ~12 min normal)');
  });

  it('fills the chart on a quiet day and a busy one alike', async () => {
    const quiet = hoursBody();
    quiet.days[6] = { ...quiet.days[6], arrivals: hourly({ 13: 0.4 }, 0.1), departures: hourly({ 13: 0.4 }, 0.1) };
    serve(quiet);
    render(<StationHours station="a" />);
    const top = async (name, h) => { fireEvent.click(await screen.findByRole('tab', { name })); return barTop(h); };
    // The plot runs from 20 at the top to 168: each day's peak reaches the upper half.
    expect(await top('Sunday', 13)).toBeLessThan(50);
    expect(await top('Monday', 8)).toBeLessThan(50);
    // And the week shades by the same activity: a dead Sunday beside Monday 8 AM's 16.
    expect(screen.getByTitle('Mon 8 AM: 16 rides/hr, draining').style.getPropertyValue('--level')).toBe('100%');
    expect(screen.getByTitle('Sun 1 PM: 0.8 rides/hr, steady').style.getPropertyValue('--level')).toBe('5%');
  });

  it('offers only the weather it was given', () => {
    const only = (...keys) => ({ live: null, scenarios: SCENARIOS.filter((s) => keys.includes(s.key)) });
    expect(weatherChoices(only('rain', 'snow')).map((c) => [c.name, c.key])).toEqual([['Normal', 'typical'], ['Rain', 'rain'], ['Snow', 'snow']]);
    expect(outlook(only('rain').scenarios)).toBe('Rain cuts rides by ~57% (~2.3× waits).');
    expect(outlook(only('snow').scenarios)).toBe('Snow cuts rides by ~37%.');
  });

  it('scales to the month, as live waits do, and never makes up a wait', () => {
    const week = typicalWeek(hoursBody({ season: { month: 'December', factor: 0.5 } }));
    expect([week[0].out[8], week[4].into[18]]).toEqual([6.5, 2.5]);
    expect(week).toHaveLength(8);
    expect(impact({ key: 'x', label: 'Fog', factor: 1 })).toBe('Fog · about as many rides as usual');
    const wet = { key: 'live', label: 'Rain', factor: 0.426 };
    expect(impact({ ...wet, summary: 'Rain', next_precip: { state: 'active' } })).toBe('Now: rain · 57% fewer rides (~2.3× waits)');
    expect(impact({ ...wet, summary: 'Clear', next_precip: { state: 'dry' } })).toBe('Earlier rain · 57% fewer rides (~2.3× waits)');
    expect(impact({ ...wet, label: 'Snow, below 32°F', summary: 'Cloudy' })).toBe('Earlier snow · 57% fewer rides (~2.3× waits)');
    expect(impact({ ...wet, label: 'Snow on ground', summary: 'Clear' })).toBe('Now: snow on ground · 57% fewer rides (~2.3× waits)');
    expect(impact(SCENARIOS[0])).toBe('Clear · 7% more rides (~0.9× waits)');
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
    expect(readout()).toContain('6 PM (now)');
    await walk(60 * 60000);
    expect(readout()).toContain('Fri 7 PM (now)');
    expect(fetch).toHaveBeenCalledTimes(2);
    await walk(5 * 60 * 60000);
    expect(readout()).toContain('Sat 12 AM (now)');
    expect(screen.getByRole('tab', { name: 'Saturday, today' }).getAttribute('aria-selected')).toBe('true');
  });

  it('keeps the averages and drops the live weather when an hourly refresh fails', async () => {
    serve(hoursBody({ live: LIVE_RAIN }));
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Live' }));
    expect(document.querySelector('.bk-hours__badge').textContent).toBe('Live · −57%');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
    await walk(60 * 60000);
    // The weather it was showing is gone, and nothing breaks for it.
    expect(readout()).toBe('Fri 7 PM (now) · ~60 min if empty2 rides/hr · steady (1 in, 1 out)');
    expect(screen.queryByRole('button', { name: /^Live/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Normal' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/Live weather did not refresh/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    serve(hoursBody({ live: LIVE_RAIN }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await walk(0);
    expect(screen.getByRole('button', { name: 'Live' })).toBeTruthy();
    expect(screen.queryByText(/Live weather did not refresh/)).toBeNull();
  });

  it('ends a holiday at midnight even if the refresh fails', async () => {
    serve(hoursBody({ now: { day: 4, hour: 18, holiday: 'Independence Day' } }));
    await open();
    expect(readout()).toContain('6 PM (now)');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
    await walk(6 * 60 * 60000);
    expect(readout()).toContain('Sat 12 AM (now)');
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
    expect(await screen.findByText(/^Busy around the clock \(~4 rides\/hr\) · steady all day$/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

it.each([
  ['bike', 'available', 0.90, 'High chance a bike is there'],
  ['ebike', 'available', 0.70, 'Likely an e-bike is there (~70%)'],
  ['dock', 'available', 0.55, '~55% chance of a dock'],
  ['bike', 'available', 0.25, 'Low: ~25% chance of a bike'],
  ['bike', 'empty', 0.6, 'About a 60% chance a bike arrives in time'],
  ['bike', 'empty', 0.08, 'About an 8% chance a bike arrives in time'],
  ['bike', 'empty', 0.11, 'About an 11% chance a bike arrives in time'],
  ['bike', 'empty', 0.18, 'About an 18% chance a bike arrives in time'],
  ['dock', 'full', 0.80, 'About an 80% chance a dock opens in time'],
  ['dock', 'full', 0.89, 'About an 89% chance a dock opens in time'],
  ['dock', 'full', 0.90, 'About a 90% chance a dock opens in time'],
  ['ebike', 'available', 0.4, '~40% chance of an e-bike'],
  ['ebike', 'empty', 0.6, 'About a 60% chance an e-bike arrives in time'],
  ['dock', 'full', 0.05, 'About a 5% chance a dock opens in time'],
  ['dock', 'full', 0.04, 'Next dock in about 4 min'],
])('describes a %s at a station that is %s with chance %s', (need, status, chance, expected) => {
  expect(arrivalOdds({ status, chance, wait_min: 4 }, need)).toBe(expected);
});
