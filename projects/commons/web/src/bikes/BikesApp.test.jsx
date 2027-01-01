import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BikesApp from './BikesApp.jsx';

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

const view = () => render(<MemoryRouter initialEntries={['/bikes']}><BikesApp /></MemoryRouter>);

function locate(coords) {
  vi.stubGlobal('navigator', { geolocation: { getCurrentPosition: (ok, fail) => (coords ? ok({ coords }) : fail()) } });
}

const LIVE = {
  age_s: 12,
  stations: {
    id: ['6331.01', '6364.07', '5492.05'],
    name: ['W 31 St & 7 Ave', 'W 37 St & Broadway', 'Washington Pl & Greene St'],
    lat: [40.74916, 40.7546, 40.7318],
    lng: [-73.9916, -73.9876, -73.9963],
    bikes: [0, 6, 12],
    ebikes: [0, 4, 5],
    docks: [40, 2, 9],
    flags: [3, 3 | 4, 3],
  },
};
const station = (over) => ({
  station: 'W 31 St & 7 Ave', station_id: '6331.01', distance_m: 60, walk_min: 1, bikes: 0, ebikes: 0, open_docks: 40,
  status: 'empty', chance: 0.2, wait_min: 8, expected_min: 7.4, reported_s: 140, docks_disabled: 0,
  verdict: { tone: 'skip', text: 'Empty: a bike in about 8 minutes' }, lat: 40.74916, lng: -73.9916, ...over,
});
const WAIT = {
  need: 'bike', live: true, feed_updated_at: new Date(Date.now() - 30000).toISOString(), age_s: 10,
  message: 'Walk to W 37 St & Broadway, a 7-minute walk: 6 bikes now. The nearest, W 31 St & 7 Ave, is empty: about 7 minutes expected.',
  stations: [station(), station({ station: 'W 37 St & Broadway', station_id: '6364.07', distance_m: 420, walk_min: 7, bikes: 6, ebikes: 4,
    open_docks: 2, status: 'available', chance: 0.97, wait_min: 12, expected_min: 7.3, lat: 40.7546, lng: -73.9876,
    verdict: { tone: 'go', text: 'Go: it will be there' } })],
};
WAIT.best = WAIT.stations[1];
const PLAN = {
  live: true, walk_only_min: 38.2,
  message: 'Walk 7 minutes to W 37 St & Broadway, ride 12 minutes to Washington Pl & Greene St, then walk 2 minutes. About 21 minutes; walking is about 38 minutes.',
  best: {
    start: station({ station: 'W 37 St & Broadway', station_id: '6364.07', walk_min: 7, bikes: 6, ebikes: 4, chance: 0.97 }),
    end: station({ station: 'Washington Pl & Greene St', station_id: '5492.05', walk_min: 2, open_docks: 9, chance: 0.81, lat: 40.7318, lng: -73.9963 }),
    ride_min: 12, expected_min: 21.4,
  },
  alternatives: [
    {
      start: station({ station: 'W 31 St & 7 Ave', station_id: '6331.01', walk_min: 2, bikes: 5, ebikes: 2, chance: 0.91 }),
      end: station({ station: 'Washington Pl & Greene St', station_id: '5492.05', walk_min: 2, open_docks: 9, chance: 0.81, lat: 40.7318, lng: -73.9963 }),
      ride_min: 14, expected_min: 23.1,
    },
  ],
};

// A search result's pick button.
const result = async (name) => (await screen.findByText(name, { selector: '.bk-search__name' })).closest('button');

// The two-way switch, the E-bike filter beside it, and which of the two is on.
const pill = (name) => screen.getByRole('radio', { name });
const ebikeSwitch = () => screen.getByRole('switch', { name: 'E-bike' });
const mode = () => within(screen.getByRole('radiogroup', { name: 'What do you need?' })).getAllByRole('radio')
  .filter((n) => n.getAttribute('aria-checked') === 'true').map((n) => n.textContent);

// One leg of the trip timeline, as text.
const tripLeg = async (end) => (await waitFor(() => {
  const node = document.querySelector(`.bk-step--${end} .bk-step__btn`);
  if (!node) throw new Error(`no ${end} leg`);
  return node;
})).textContent;

const HERE = station({ station: 'W 37 St & Broadway', station_id: '6364.07', how: 'here', travel_min: 0, walk_back_min: 0,
  wait_min: 13, expected_min: 13, chance: 0, lat: 40.7546, lng: -73.9876 });
const OPTIONS = {
  need: 'bike',
  station: HERE,
  options: [
    HERE,
    station({ how: 'walk', travel_min: 3.5, walk_back_min: 0, bikes: 6, ebikes: 4, status: 'available', chance: 0.83,
      wait_min: 17, expected_min: 6.4, verdict: { tone: 'likely', text: 'Likely there when you arrive' } }),
  ],
  message: 'Walk 4 minutes to W 31 St & 7 Ave: 6 bikes there now, about 8 in 10 one is left. About 6 minutes in all. Waiting here is about 13 minutes.',
};
OPTIONS.best = OPTIONS.options[1];

const PLACES = {
  places: [
    { label: 'Citi Bike - W 37 St & Broadway', area: 'Manhattan', kind: 'bicycle_rental', lat: 40.7546, lng: -73.9876 },
    { label: '350 5th Avenue', area: 'Manhattan', kind: 'address', lat: 40.74844, lng: -73.98566 },
  ],
};

const EXPLORE = {
  window: ['2025-11', '2026-10'],
  stations: { id: ['6364.07', '5492.05'], name: ['W 37 St & Broadway', 'Washington Pl & Greene St'], lat: [40.7546, 40.7318],
    lng: [-73.9876, -73.9963], rates: [Array(48).fill(400), Array(48).fill(200)] },
  history: { month: ['2026-02'], nyc: [1200000], jc: [60000] },
};
const HOURS = { station_id: '6364.07', model_window: ['2025-11', '2026-10'], departures: Array(48).fill(4), arrivals: Array(48).fill(4) };
HOURS.departures[8] = 14;
// Mondays empty at 8 AM, Fridays at 6 PM.
HOURS.granularity = 'dow';
HOURS.days = Array.from({ length: 7 }, (_, d) => ({
  departures: Array.from({ length: 24 }, (_h, h) => (h === (d === 4 ? 18 : 8) ? (d === 4 ? 9 : 14) : 4)), arrivals: Array(24).fill(4),
}));
HOURS.weather = { live: null, scenarios: [{ key: 'rain', label: 'Rain', factor: 0.426, pct: 43, wait_multiplier: 2.35 }] };

function api() {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    calls.push(url);
    const path = new URL(url, 'https://site.test').pathname;
    const body = {
      '/bikes/live': LIVE,
      '/bikes/wait': WAIT,
      '/bikes/plan': PLAN,
      '/bikes/places': PLACES,
      '/bikes/explore.json': EXPLORE,
      '/bikes/stations/6364.07/hours': HOURS,
      '/bikes/options': { ...OPTIONS, answer: OPTIONS.message },
      '/bikes/resolve-map-link': {
        kind: 'route',
        from: { name: 'Penn Station', lat: 40.75021, lng: -73.99161 },
        to: { name: 'W 37 St & Broadway', lat: 40.7546, lng: -73.9876 },
      },
    }[path];
    return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
  }));
  return calls;
}

describe('Cozy Bikes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.clear();
    window.history.replaceState({}, '', '/bikes');
  });

  it('starts on the map collapsed in the saved mode, and switches cleanly between Get a bike, E-bike and Park', async () => {
    const calls = api();
    window.localStorage.setItem('cozy-bikes.need', 'dock');
    locate({ latitude: 40.750212, longitude: -73.991612 });
    view();
    expect(document.querySelector('.bk-page.is-map')).toBeTruthy();
    expect(document.querySelector('.bk-sheet2.is-collapsed')).toBeTruthy();
    expect(mode()).toEqual(['Park']);
    expect(screen.getByText('Where are you parking?', { selector: 'b' })).toBeTruthy();
    const locateBtns = await screen.findAllByText('Use my location');
    fireEvent.click(locateBtns[0].closest('button'));
    await waitFor(() => expect(calls).toContain('https://api.example.test/bikes/wait?lat=40.75021&lng=-73.99161&need=dock&limit=5'));
    fireEvent.click(pill('Get a bike'));
    await waitFor(() => expect(calls).toContain('https://api.example.test/bikes/wait?lat=40.75021&lng=-73.99161&need=bike&limit=5'));
    expect(window.localStorage.getItem('cozy-bikes.need')).toBe('bike');
    fireEvent.click(ebikeSwitch());
    await waitFor(() => expect(calls).toContain('https://api.example.test/bikes/wait?lat=40.75021&lng=-73.99161&need=ebike&limit=5'));
  });

  it('shows the live weather before you locate, and under the best pick until the answer brings its own', async () => {
    api();
    const weather = { temp_f: 54, feels_like_f: 53, wind_mph: 4, summary: 'Clear', factor: 1, holiday: null, next_hours: [],
      next_precip: { state: 'soon', kind: 'rain', in_min: 100, at: '6 PM', prob: 70, text: 'Rain around 6 PM' } };
    const feed = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url) => (new URL(url).pathname === '/bikes/live'
      ? { ok: true, status: 200, json: async () => ({ ...LIVE, weather }) } : feed(url))));
    locate({ latitude: 40.750212, longitude: -73.991612 });
    view();
    // The sheet starts collapsed on a phone: the weather is in its peek, and one tap opens the forecast.
    const chip = await screen.findByRole('button', { name: /Open the forecast/ });
    expect(chip.closest('.bk-sheet2.is-collapsed .bk-sheet2__peek-idle')).toBeTruthy();
    expect(chip.textContent).toContain('54°F · Clear');
    expect(chip.textContent).toContain('Rain ~6 PM');
    expect(document.querySelector('.bk-sheet2__intro .bk-weather').open).toBe(false);
    fireEvent.click(chip);
    expect(document.querySelector('.bk-sheet2.is-half .bk-sheet2__content:not(.is-hidden-mobile) .bk-weather').open).toBe(true);
    expect(document.querySelector('.bk-sheet2__intro .bk-weather summary').textContent).toContain('54°F · Clear');
    fireEvent.click((await screen.findAllByText('Use my location'))[0].closest('button'));
    await waitFor(() => expect(document.querySelector('.bk-results .bk-weather summary')?.textContent).toContain('54°F · Clear'));
    expect(document.querySelectorAll('.bk-weather')).toHaveLength(1);
  });

  it('draws routes to nearby stations, ranks them in the sheet, and relocates from the map controls', async () => {
    const calls = api();
    locate({ latitude: 40.750212, longitude: -73.991612 });
    view();
    fireEvent.click((await screen.findAllByText('Use my location'))[0].closest('button'));
    expect(await screen.findByText(WAIT.message)).toBeTruthy();
    const rows = [...document.querySelectorAll('.bk-sheet2 .bk-station')];
    expect(rows.map((r) => r.querySelector('b').textContent)).toEqual(['W 31 St & 7 Ave']);
    const hero = screen.getByRole('article', { name: 'Best to get a bike: W 37 St & Broadway' });
    expect(within(hero).getByText('Go')).toBeTruthy();
    expect(within(hero).getByText('High chance a bike is there')).toBeTruthy();
    expect(hero.querySelector('.bk-hero__time').textContent).toBe('7 minwalk');
    expect(within(hero).getByText('Mostly e-bikes')).toBeTruthy();
    expect([...hero.querySelectorAll('.bk-stat')].map((n) => n.textContent)).toEqual(['2Classic', '4E-bikes', '2Docks']);
    expect(within(hero).getByText(/^The nearest, W 31 St & 7 Ave, is empty/)).toBeTruthy();
    expect(within(rows[0]).getByText('1 min walk · 0 classic, 0 e-bikes, 40 docks · about a 20% chance a bike arrives in time')).toBeTruthy();
    await waitFor(() => expect(document.querySelectorAll('.bk-route')).toHaveLength(2));
    expect(document.querySelectorAll('.bk-route.is-best')).toHaveLength(1);
    expect(document.querySelectorAll('.bk-local__unknown')).toHaveLength(1);

    // Relocating from the thumb-zone map control asks again from the new position.
    locate({ latitude: 40.7359, longitude: -73.9911 });
    fireEvent.click(document.querySelector('.bk-map2__controls .bk-locate'));
    await waitFor(() => expect(calls).toContain('https://api.example.test/bikes/wait?lat=40.7359&lng=-73.9911&need=bike&limit=5'));
    expect(screen.getByRole('status').textContent).toMatch(/^Citi Bike data from \d+:\d\d [AP]M · checked just now/);

    // A failed refresh keeps the stations, dimmed, and says so.
    const working = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({ detail: 'Live Citi Bike dock data is unavailable.' }) })));
    fireEvent.click(screen.getByText('Refresh').closest('button'));
    expect(await screen.findByText(/^Couldn't refresh\. Showing Citi Bike data from/)).toBeTruthy();
    expect(document.querySelector('.bk-results.is-stale')).toBeTruthy();
    vi.stubGlobal('fetch', working);

    fireEvent.click(pill('Park'));
    expect(document.querySelector('.bk-page').dataset.mode).toBe('dock');
    await waitFor(() => expect(calls).toContain('https://api.example.test/bikes/wait?lat=40.7359&lng=-73.9911&need=dock&limit=5'));
  });

  it('plans a trip right on the map, lets you switch dock pairs, and hands off to watch destination docks', async () => {
    const calls = api();
    locate({ latitude: 40.750212, longitude: -73.991612 });
    view();
    fireEvent.click((await screen.findAllByText('Use my location'))[0].closest('button'));
    await waitFor(() => expect(calls.some((u) => u.includes('/bikes/wait'))).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'Plan a trip' }));
    const toInput = await screen.findByLabelText('To');
    fireEvent.focus(toInput);
    fireEvent.change(toInput, { target: { value: '37 broad' } });
    fireEvent.click(await result('W 37 St & Broadway'));

    await waitFor(() => expect(calls.some((u) => u.startsWith('https://api.example.test/bikes/plan?from_lat=40.75021&from_lng=-73.99161&to_lat=40.7546&to_lng=-73.9876'))).toBe(true));
    expect(await tripLeg('start')).toBe('W 37 St & Broadway6 bikes now, mostly e-bikes ~97% chance of a bike');
    expect(await tripLeg('end')).toBe('Washington Pl & Greene St9 docks now ~81% chance of a dock');
    expect(document.querySelector('.bk-compare__line').textContent).toBe('21 min by bike saves 17 min vs walking');
    expect(screen.getByRole('link', { name: 'Maps directions to W 37 St & Broadway' }).getAttribute('href')).toContain('travelmode=walking&origin=40.75021%2C-73.99161');
    // Route legs and local NYC one-way riding tips render cleanly.
    await waitFor(() => expect(document.querySelector('.bk-trip-lines')).toBeTruthy());
    expect(document.querySelector('.bk-route--trip')).toBeTruthy();
    expect(screen.getByText(/Heading downtown/i)).toBeTruthy();

    // Selecting an alternative dock pair updates the timeline.
    fireEvent.click(screen.getByText('W 31 St & 7 Ave → Washington Pl & Greene St').closest('button'));
    await waitFor(async () => expect(await tripLeg('start')).toBe('W 31 St & 7 Ave5 bikes now ~91% chance of a bike'));

    // "Watch docks" on the dropoff leg hands off to live Dock mode around the destination.
    fireEvent.click(screen.getByRole('button', { name: 'Watch docks at your destination' }));
    expect(document.querySelector('.bk-page').dataset.mode).toBe('dock');
    await waitFor(() => expect(calls).toContain('https://api.example.test/bikes/wait?lat=40.7546&lng=-73.9876&need=dock&limit=5'));
    // Only for this visit: tomorrow still opens on bikes.
    expect(window.localStorage.getItem('cozy-bikes.need')).toBeNull();
    expect(mode()).toEqual(['Park']);
    fireEvent.click(pill('Get a bike'));
    fireEvent.click(ebikeSwitch());
    expect(window.localStorage.getItem('cozy-bikes.need')).toBe('ebike');
  });

  it('deduplicates OSM Citi Bike search results and renders action-first station sheets', async () => {
    const calls = api();
    view();
    const search = await screen.findByLabelText('Search an address, place or station');
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: '350 5th' } });
    fireEvent.click(await result('350 5th Avenue'));
    // Duplicate "Citi Bike - ..." OSM POI should never appear.
    expect(screen.queryByText('Citi Bike - W 37 St & Broadway')).toBeNull();
    await waitFor(() => expect(calls).toContain('https://api.example.test/bikes/wait?lat=40.74844&lng=-73.98566&need=bike&limit=5'));
    expect(await screen.findByText('350 5th Avenue', { selector: '.bk-searchbar__picked span' })).toBeTruthy();

    // Tapping a station opens its sheet with counts, Maps link, Plan buttons, and tappable fallback options.
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect' }));
    await waitFor(() => expect(calls).toContain('https://api.example.test/bikes/options?station=6364.07&need=bike'));
    const sheet = await waitFor(() => {
      const node = document.querySelector('.bk-sheet__station');
      if (!node) throw new Error('no station sheet');
      return node;
    });
    const decide = within(sheet).getByRole('region', { name: 'Wait or move' });
    expect(within(decide).getByRole('heading', { name: 'Walk to W 31 St & 7 Ave' })).toBeTruthy();
    expect(within(decide).getByText('About 6 min in all, vs about 13 min waiting here.')).toBeTruthy();
    const sides = [...decide.querySelectorAll('.bk-decide__side')].map((n) => n.textContent);
    expect(sides).toEqual([
      'Best moveFaster6 min totalWalk 4 min → W 31 St & 7 AveLikely a bike is there (~83%)',
      'Wait here~13 minNext bike in about 13 min Usual time at this hour',
    ]);
    expect(within(decide).getByRole('link', { name: 'Directions to W 31 St & 7 Ave' }).getAttribute('href')).toContain('40.74916%2C-73.9916');
    expect(within(sheet).getByRole('link', { name: 'Directions to W 37 St & Broadway' }).getAttribute('href')).toContain('40.7546%2C-73.9876');
    expect(document.querySelector('.bk-dot__name').textContent).toBe('W 37 St & Broadway');

    fireEvent.click(within(sheet).getByRole('button', { name: /Nearby/ }));
    await waitFor(() => expect(document.querySelector('.bk-sheet__station')).toBeNull());
    expect(screen.getByText('W 37 St & Broadway', { selector: '.bk-searchbar__picked span' })).toBeTruthy();
  });

  it('opens directly in on-map trip mode for ?tab=plan links and restores shared ?from=&to= trips', async () => {
    const calls = api();
    window.history.replaceState({}, '', '/bikes?tab=plan&from=40.75021,-73.99161,Start&to=40.7546,-73.9876,End&ebike=1');
    view();
    expect(await screen.findByRole('region', { name: 'Plan a trip' })).toBeTruthy();
    await waitFor(() => expect(calls.some((u) => u.includes('/bikes/plan?from_lat=40.75021&from_lng=-73.99161&to_lat=40.7546&to_lng=-73.9876&ebike=true'))).toBe(true));
    expect(await screen.findByRole('button', { name: 'Share trip link' })).toBeTruthy();
  });

  it('auto-locates when geolocation permission is already granted and lets you pin Home/Work', async () => {
    const calls = api();
    const watchPosition = vi.fn((ok) => { ok({ coords: { latitude: 40.75021, longitude: -73.99161 } }); return 7; });
    const clearWatch = vi.fn();
    vi.stubGlobal('navigator', {
      geolocation: {
        getCurrentPosition: (ok) => ok({ coords: { latitude: 40.75021, longitude: -73.99161 } }),
        watchPosition,
        clearWatch,
      },
      permissions: { query: async () => ({ state: 'granted' }) },
    });
    view();
    await waitFor(() => expect(calls).toContain('https://api.example.test/bikes/wait?lat=40.75021&lng=-73.99161&need=bike&limit=5'));
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save as Home' }));
    expect(await screen.findByRole('button', { name: 'Saved as Home' })).toBeTruthy();
    expect(JSON.parse(window.localStorage.getItem('cozy-bikes.saved')).home.name).toBe('W 37 St & Broadway');
  });

  it('imports a Google Maps link via ?import= and via pasting a short link into search', async () => {
    const calls = api();
    const gmaps = 'https://www.google.com/maps/dir/Start/End/@40.75,-73.99,14z/data=!1m5!2m2!1d-73.99161!2d40.75021!1m5!2m2!1d-73.9876!2d40.7546';
    window.history.replaceState({}, '', `/bikes?import=${encodeURIComponent(gmaps)}`);
    view();
    await waitFor(() => expect(calls.some((u) => u.startsWith('https://api.example.test/bikes/plan?from_lat=40.75021&from_lng=-73.99161&to_lat=40.7546&to_lng=-73.9876'))).toBe(true));

    // Closing trip mode and pasting a short maps.app.goo.gl link resolves via /bikes/resolve-map-link.
    fireEvent.click(screen.getByRole('button', { name: 'Close trip planner' }));
    const search = await screen.findByLabelText('Search an address, place or station');
    fireEvent.paste(search, { clipboardData: { getData: () => 'https://maps.app.goo.gl/short123' } });
    await waitFor(() => expect(calls.some((u) => u.startsWith('https://api.example.test/bikes/resolve-map-link?url='))).toBe(true));
    expect(await tripLeg('start')).toContain('6 bikes now');
  });

  it.each([
    [null, null],
    [null, { lat: 40.74916, lng: -73.9916 }],
    [{ lat: 40.7318, lng: -73.9963 }, { lat: 40.74916, lng: -73.9916 }],
  ])('opens on the last spot %j before Home %j without requesting directions', async (last, home) => {
    const calls = api();
    localStorage.setItem('cozy-bikes.saved', JSON.stringify({ home }));
    localStorage.setItem('cozy-bikes.lastSpot', JSON.stringify(last));
    view();
    await screen.findByRole('img', { name: /^Map of Citi Bike stations/ });
    const dot = document.querySelector('.bk-dot circle');
    expect(Math.abs(Number(dot.getAttribute('cx')) - 180)).toBeLessThan(last || home ? 1 : 50);
    expect(Math.abs(Number(dot.getAttribute('cy')) - 210)).toBeLessThan(last || home ? 1 : 50);
    expect(calls.some((url) => url.includes('/bikes/wait'))).toBe(false);
  });

  it('gives a shared location priority over saved history', async () => {
    const calls = api();
    localStorage.setItem('cozy-bikes.lastSpot', JSON.stringify({ lat: 40.7318, lng: -73.9963 }));
    window.history.replaceState({}, '', '/bikes?lat=40.74916&lng=-73.9916');
    view();
    await waitFor(() => expect(calls.some((url) => url.includes('/bikes/wait?lat=40.74916&lng=-73.9916'))).toBe(true));
  });

  it('explains a blocked location', async () => {
    api();
    locate(null);
    view();
    fireEvent.click((await screen.findAllByText('Use my location'))[0].closest('button'));
    expect((await screen.findAllByRole('alert'))[0].textContent).toBe('Could not get your location. Try again or search above.');
  });
});

const HOME = { name: 'W 37 St & Broadway', lat: 40.7546, lng: -73.9876, station: '6364.07' };
const START = { latitude: 40.735, longitude: -73.991 };

// Each story counts the taps it needs from a page that already knows where you are.
describe('rider stories in three taps or fewer', () => {
  let taps;
  const tap = (node) => { taps += 1; fireEvent.click(node); };
  const open = () => {
    taps = 0;
    vi.stubGlobal('navigator', {
      geolocation: { getCurrentPosition: (ok) => ok({ coords: START }), watchPosition: (ok) => { ok({ coords: START }); return 1; }, clearWatch: () => {} },
      permissions: { query: async () => ({ state: 'granted' }) },
    });
    view();
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.clear();
    window.history.replaceState({}, '', '/bikes');
  });

  it('shows the best pick with directions in no taps, and keeps it in the lowered panel', async () => {
    api();
    open();
    const hero = await screen.findByRole('article', { name: 'Best to get a bike: W 37 St & Broadway' });
    expect(within(hero).getByRole('link', { name: 'Directions' }).getAttribute('href')).toContain('40.7546%2C-73.9876');
    expect(taps).toBe(0);
    const handle = screen.getByRole('button', { name: 'Raise the panel' });
    fireEvent.click(handle, { detail: 0 });
    fireEvent.click(handle, { detail: 0 });
    expect(document.querySelector('.bk-sheet2__peek').textContent).toBe('GoBike at: W 37 St & Broadway7 min6 bikes · mostly e-bikes · high chance a bike is there');
  });

  it('answers wait or move at an empty station in one tap', async () => {
    api();
    open();
    tap(await screen.findByRole('button', { name: 'Inspect' }));
    expect(await screen.findByRole('link', { name: 'Directions to W 31 St & 7 Ave' })).toBeTruthy();
    expect(taps).toBe(1);
  });

  it('points to a safer station when this one will likely run out before you arrive', async () => {
    const calls = api();
    const base = globalThis.fetch;
    const risky = station({ walk_min: 5, bikes: 1, status: 'available', chance: 0.45, expected_min: 9, docks_disabled: 2,
      verdict: { tone: 'risky', text: 'Risky' } });
    const bodies = {
      '/bikes/wait': { ...WAIT, stations: [risky, WAIT.best] },
      '/bikes/options': { need: 'bike', station: { ...risky, how: 'here' }, best: { ...risky, how: 'here' }, options: [{ ...risky, how: 'here' }], message: '' },
    };
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const body = bodies[new URL(url).pathname];
      return body ? { ok: true, status: 200, json: async () => body } : base(url);
    }));
    open();
    tap(await screen.findByText('W 31 St & 7 Ave', { selector: '.bk-station b' }));
    const card = await screen.findByRole('region', { name: 'This station or a better bet' });
    expect(within(card).getByRole('heading', { name: 'Safer: W 37 St & Broadway' })).toBeTruthy();
    expect(screen.getByText('2 broken')).toBeTruthy();
    expect(calls.length).toBeGreaterThan(0);
    expect(taps).toBe(1);
  });

  it('plans a trip home in one tap, with the start already set', async () => {
    const calls = api();
    window.localStorage.setItem('cozy-bikes.saved', JSON.stringify({ home: HOME }));
    open();
    await screen.findByRole('article');
    tap(screen.getByRole('button', { name: 'Trip to Home' }));
    await waitFor(() => expect(calls.some((u) => u.includes('/bikes/plan?from_lat=40.735&from_lng=-73.991&to_lat=40.7546&to_lng=-73.9876'))).toBe(true));
    expect(await tripLeg('end')).toContain('9 docks now');
    expect(taps).toBe(1);
  });

  it('sets Home from the strip by picking a place', async () => {
    api();
    open();
    await screen.findByRole('article');
    tap(screen.getByRole('button', { name: 'Set Home / Work' }));
    const search = await screen.findByLabelText('Home address or station');
    fireEvent.change(search, { target: { value: '37 broad' } });
    tap(await result('W 37 St & Broadway'));
    expect(await screen.findByRole('button', { name: 'Trip to Home' })).toBeTruthy();
    expect(JSON.parse(window.localStorage.getItem('cozy-bikes.saved')).home.name).toBe('W 37 St & Broadway');
    expect(taps).toBe(2);
  });

  it('never saves a station as Home from the panel, only from search or the map', async () => {
    api();
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url) => (url.includes('/bikes/options?station=6331.01')
      ? { ok: true, status: 200, json: async () => ({ ...OPTIONS, station: OPTIONS.options[1] }) } : base(url))));
    open();
    await screen.findByRole('article');
    const saved = () => window.localStorage.getItem('cozy-bikes.saved');
    const start = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Set Home / Work' }));
      expect(await screen.findByText('Setting Home')).toBeTruthy();
    };
    const back = async () => fireEvent.click(await screen.findByRole('button', { name: 'Close' }));

    await start();
    fireEvent.click(screen.getByRole('button', { name: 'Inspect' }));
    expect(await screen.findByRole('region', { name: 'At W 37 St & Broadway' })).toBeTruthy();
    expect([saved(), screen.queryByText('Setting Home')]).toEqual([null, null]);
    await back();

    await start();
    fireEvent.click(screen.getByText('W 31 St & 7 Ave', { selector: '.bk-station b' }));
    expect([saved(), screen.queryByText('Setting Home')]).toEqual([null, null]);
    await back();

    await start();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Setting Home')).toBeNull();

    // Tapping away gives it up; tapping the map keeps it, and a station there is the answer.
    await start();
    fireEvent.pointerDown(document.querySelector('.bk-sheet2'));
    expect(screen.queryByText('Setting Home')).toBeNull();
    await start();
    const svg = screen.getByRole('img', { name: /^Map of Citi Bike stations/ });
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 360, height: 420, right: 360, bottom: 420 });
    const dot = document.querySelector('.bk-dot circle');
    const spot = { pointerId: 1, clientX: Number(dot.getAttribute('cx')), clientY: Number(dot.getAttribute('cy')) };
    fireEvent.pointerDown(svg, spot);
    expect(screen.getByText('Setting Home')).toBeTruthy();
    fireEvent.pointerUp(svg, spot);
    expect(JSON.parse(saved()).home.name).toBe('W 31 St & 7 Ave');
    expect(screen.queryByText('Setting Home')).toBeNull();
  });

  it('shows the new mode loading or failing, never the old mode\'s answer', async () => {
    api();
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url) => (new URL(url).searchParams.get('need') === 'dock'
      ? { ok: false, status: 503, json: async () => ({ detail: 'Live Citi Bike dock data is unavailable.' }) } : base(url))));
    open();
    await screen.findByRole('article');
    tap(pill('Park'));
    expect(screen.queryByRole('article')).toBeNull();
    expect((await screen.findByRole('alert')).textContent).toBe('Live Citi Bike dock data is unavailable.');
    expect(screen.queryByRole('article')).toBeNull();
  });

  it('offers My location at one end only', async () => {
    api();
    open();
    await screen.findByRole('article');
    fireEvent.click(screen.getByRole('button', { name: 'Plan a trip' }));
    fireEvent.focus(await screen.findByLabelText('To'));
    expect(await screen.findByRole('region', { name: 'To suggestions' })).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'To suggestions' })).queryByText('My location')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Swap start and destination' }));
    fireEvent.focus(await screen.findByLabelText('From'));
    expect(within(await screen.findByRole('region', { name: 'From suggestions' })).queryByText('My location')).toBeNull();
  });

  it('says a tie is a tie, and why a leg has no odds', async () => {
    api();
    const base = globalThis.fetch;
    let body;
    vi.stubGlobal('fetch', vi.fn(async (url) => (new URL(url, 'https://site.test').pathname === '/bikes/plan'
      ? { ok: true, status: 200, json: async () => body } : base(url))));
    const late = { ...PLAN.best, end: { ...PLAN.best.end, chance: null } };
    body = { ...PLAN, live: true, walk_only_min: 21, best: late, alternatives: [] };
    window.localStorage.setItem('cozy-bikes.saved', JSON.stringify({ home: HOME }));
    open();
    await screen.findByRole('article');
    tap(screen.getByRole('button', { name: 'Trip to Home' }));
    expect(await screen.findByText('About the same as walking')).toBeTruthy();
    expect(screen.queryByText('Walking is faster')).toBeNull();
    expect(screen.getByText('Too far ahead for live odds at the dropoff dock — timing only.')).toBeTruthy();
    body = { ...body, best: { ...late, start: { ...late.start, chance: null } } };
    tap(screen.getByRole('tab', { name: '1h' }));
    expect(await screen.findByText('Too far ahead for live odds — timing only.')).toBeTruthy();
  });

  it('switches to e-bikes in one tap and keeps the trip toggle and mode in step', async () => {
    const calls = api();
    open();
    await screen.findByRole('article');
    tap(ebikeSwitch());
    await waitFor(() => expect(calls.some((u) => u.includes('need=ebike'))).toBe(true));
    expect(taps).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Plan a trip' }));
    await screen.findByRole('region', { name: 'Plan a trip' });
    const toggle = ebikeSwitch();
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Close trip planner' }));
    expect(mode()).toEqual(['Get a bike']);
    expect(ebikeSwitch().getAttribute('aria-checked')).toBe('false');
  });

  describe('getting a bike or parking', () => {
    // Every mode answers with its own need, as the API does.
    const byNeed = () => {
      const calls = api();
      const base = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn(async (url) => {
        const u = new URL(url, 'https://site.test');
        if (u.pathname !== '/bikes/wait') return base(url);
        calls.push(url);
        return { ok: true, status: 200, json: async () => ({ ...WAIT, need: u.searchParams.get('need') }) };
      }));
      return calls;
    };
    const kept = () => window.localStorage.getItem('cozy-bikes.need');
    const lower = () => {
      const handle = screen.getByRole('button', { name: 'Raise the panel' });
      fireEvent.click(handle, { detail: 0 });
      fireEvent.click(handle, { detail: 0 });
      return document.querySelector('.bk-sheet2__peek').textContent;
    };
    const active = () => [...document.querySelectorAll('.bk-hero .bk-stat.is-active span')].map((n) => n.textContent);
    const legend = () => [...document.querySelectorAll('.bk-legend--ramp li')].map((n) => n.textContent);

    it('asks one question with two answers, and offers E-bike only for a bike', async () => {
      byNeed();
      open();
      expect(within(screen.getByRole('radiogroup', { name: 'What do you need?' })).getAllByRole('radio').map((n) => n.textContent))
        .toEqual(['Get a bike', 'Park']);
      expect(mode()).toEqual(['Get a bike']);
      expect(ebikeSwitch().getAttribute('aria-checked')).toBe('false');
      tap(ebikeSwitch());
      expect([mode(), ebikeSwitch().getAttribute('aria-checked'), kept()]).toEqual([['Get a bike'], 'true', 'ebike']);
      tap(ebikeSwitch());
      expect([ebikeSwitch().getAttribute('aria-checked'), kept()]).toEqual(['false', 'bike']);
      tap(pill('Park'));
      expect([mode(), kept()]).toEqual([['Park'], 'dock']);
      expect(screen.queryByRole('switch', { name: 'E-bike' })).toBeNull();
      expect(taps).toBe(3);
    });

    it('goes back from Park to the bike you had, even on another day', async () => {
      byNeed();
      open();
      tap(ebikeSwitch());
      tap(pill('Park'));
      tap(pill('Get a bike'));
      expect([mode(), ebikeSwitch().getAttribute('aria-checked'), kept()]).toEqual([['Get a bike'], 'true', 'ebike']);
      tap(pill('Park'));
      cleanup();
      open();
      expect(mode()).toEqual(['Park']);
      tap(pill('Get a bike'));
      expect(ebikeSwitch().getAttribute('aria-checked')).toBe('true');
      tap(ebikeSwitch());
      tap(pill('Park'));
      tap(pill('Get a bike'));
      expect(ebikeSwitch().getAttribute('aria-checked')).toBe('false');
    });

    it.each([['bike', 'Get a bike', 'false'], ['ebike', 'Get a bike', 'true'], ['dock', 'Park', undefined]])(
      'opens ?need=%s on %s without changing the saved choice', async (need, name, ebike) => {
        const calls = byNeed();
        window.localStorage.setItem('cozy-bikes.need', need === 'dock' ? 'ebike' : 'dock');
        window.history.replaceState({}, '', `/bikes?need=${need}`);
        open();
        expect(mode()).toEqual([name]);
        expect(screen.queryByRole('switch', { name: 'E-bike' })?.getAttribute('aria-checked')).toBe(ebike);
        await waitFor(() => expect(calls.some((u) => u.includes(`need=${need}`))).toBe(true));
        expect(kept()).toBe(need === 'dock' ? 'ebike' : 'dock');
      });

    it.each([
      ['bike', 'Best to get a bike', 'GoBike at: W 37 St & Broadway', ['Classic', 'E-bikes'], ['3+ bikes', '1–2 bikes', 'No bikes'], 'Other bikes nearby'],
      ['ebike', 'Best for an e-bike', 'GoE-bike at: W 37 St & Broadway', ['E-bikes'], ['3+ e-bikes', '1–2 e-bikes', 'No e-bikes'], 'Other e-bikes nearby'],
      ['dock', 'Best to park', 'GoPark at: W 37 St & Broadway', ['Docks'], ['3+ open docks', '1–2 open docks', 'Full'], 'Other docks nearby'],
    ])('names the %s errand everywhere it answers', async (need, best, peek, counts, levels, others) => {
      byNeed();
      window.history.replaceState({}, '', `/bikes?need=${need}`);
      open();
      const hero = await screen.findByRole('article', { name: `${best}: W 37 St & Broadway` });
      expect(within(hero).getByText(best)).toBeTruthy();
      expect(active()).toEqual(counts);
      expect(legend()).toEqual([...levels, 'Closed', 'Not reporting']);
      await waitFor(() => expect(document.querySelector('.bk-key')?.textContent).toBe(`Numbers: ${levels[0].slice(3)}`));
      expect(screen.getByText(others)).toBeTruthy();
      // The other kind of bike is no answer to where to park.
      await waitFor(() => expect(document.querySelectorAll('.bk-other')).toHaveLength(need === 'dock' ? 0 : 1));
      expect(lower()).toContain(peek);
    });

    it('moves e-bikes over from before the two choices were kept apart', () => {
      byNeed();
      window.localStorage.setItem('cozy-bikes.need', 'ebike');
      open();
      tap(pill('Park'));
      expect([kept(), window.localStorage.getItem('cozy-bikes.bike')]).toEqual(['dock', 'ebike']);
      cleanup();
      open();
      tap(pill('Get a bike'));
      expect(ebikeSwitch().getAttribute('aria-checked')).toBe('true');
    });

    it('moves between Get a bike and Park with the arrow keys, as one tab stop', () => {
      byNeed();
      open();
      const stops = () => ['Get a bike', 'Park'].map((name) => pill(name).tabIndex);
      expect(stops()).toEqual([0, -1]);
      pill('Get a bike').focus();
      fireEvent.keyDown(document.activeElement, { key: 'ArrowRight' });
      expect([mode(), stops(), document.activeElement]).toEqual([['Park'], [-1, 0], pill('Park')]);
      fireEvent.keyDown(document.activeElement, { key: 'ArrowLeft' });
      expect([mode(), stops(), document.activeElement]).toEqual([['Get a bike'], [0, -1], pill('Get a bike')]);
      fireEvent.keyDown(document.activeElement, { key: 'Enter' });
      expect(mode()).toEqual(['Get a bike']);
    });

    it('gives distances while you look for a dock, and the walk left at a destination', async () => {
      byNeed();
      open();
      tap(pill('Park'));
      const hero = async () => (await screen.findByRole('article', { name: 'Best to park: W 37 St & Broadway' }));
      const pills = () => [...document.querySelectorAll('.bk-pill-time')].map((n) => n.textContent);
      expect((await hero()).querySelector('.bk-hero__time').textContent).toBe('0.3 miaway');
      const directions = within(await hero()).getByRole('link', { name: 'Directions' }).href;
      expect(directions).toContain('travelmode=bicycling');
      expect(document.querySelector('.bk-station').textContent).toContain('200 ft away · 40 open docks, 0 bikes');
      await waitFor(() => expect(pills()).toContain('0.3 mi'));
      expect(document.querySelector('.bk-results').textContent).not.toMatch(/min walk|Walk to/);
      const search = screen.getByLabelText('Search an address, place or station');
      fireEvent.change(search, { target: { value: '350 5th' } });
      fireEvent.click(await result('350 5th Avenue'));
      await waitFor(async () => expect((await hero()).querySelector('.bk-hero__time').textContent).toBe('7 minwalk from dock'));
      expect(document.querySelector('.bk-station').textContent).toContain('1 min walk from dock · 40 open docks');
      await waitFor(() => expect(pills()).toContain('7 min'));
      expect(lower()).toContain('2 open docks · 7 min walk from dock');
    });

    it('explains the map\'s numbers only while there are some', async () => {
      byNeed();
      open();
      const key = () => document.querySelector('.bk-key')?.textContent;
      // Before an answer the map is zoomed out to bare dots.
      expect(key()).toBeUndefined();
      await screen.findByRole('article');
      await waitFor(() => expect(key()).toBe('Numbers: bikes'));
      fireEvent.click(screen.getByRole('button', { name: 'Plan a trip' }));
      expect(key()).toBeUndefined();
    });

    describe('from a trip', () => {
      const trip = async (start) => {
        const calls = byNeed();
        const base = globalThis.fetch;
        // Every station asked about is well stocked, for whatever was asked.
        vi.stubGlobal('fetch', vi.fn(async (url) => {
          const u = new URL(url, 'https://site.test');
          if (u.pathname !== '/bikes/options') return base(url);
          const [id, need] = [u.searchParams.get('station'), u.searchParams.get('need')];
          const here = station({ station: LIVE.stations.name[LIVE.stations.id.indexOf(id)], station_id: id, how: 'here', travel_min: 0, walk_back_min: 0,
            bikes: 12, ebikes: 5, open_docks: 9, status: 'available', chance: 1, expected_min: 0, verdict: { tone: 'go' } });
          return { ok: true, status: 200, json: async () => ({ need, station: here, options: [here], best: here }) };
        }));
        window.localStorage.setItem('cozy-bikes.need', start);
        window.localStorage.setItem('cozy-bikes.bike', 'ebike');
        window.localStorage.setItem('cozy-bikes.saved', JSON.stringify({ home: HOME }));
        open();
        await screen.findByRole('article');
        fireEvent.click(screen.getByRole('button', { name: 'Trip to Home' }));
        await tripLeg('end');
        return calls;
      };
      const inspect = async (end) => {
        fireEvent.click(document.querySelector(`.bk-step--${end} .bk-step__btn`));
        return within(await screen.findByRole('region', { name: /^At / }));
      };
      const travel = (card, name) => new URL(card.getByRole('link', { name: `Directions to ${name}` }).href).searchParams.get('travelmode');

      it.each(['ebike', 'dock'])('opens the pickup as a place to get a bike, coming from %s', async (start) => {
        await trip(start);
        const card = await inspect('start');
        expect(card.getByText('Take an e-bike here')).toBeTruthy();
        expect(card.getByText('7 min walk · high chance an e-bike is there')).toBeTruthy();
        expect(travel(card, 'W 37 St & Broadway')).toBe('walking');
        expect(await card.findByText(/if empty \(any bike\)/)).toBeTruthy();
        expect([mode(), ebikeSwitch().getAttribute('aria-checked'), kept()]).toEqual([['Get a bike'], 'true', start]);
      });

      it.each(['ebike', 'dock'])('opens the dropoff as a place to park, coming from %s', async (start) => {
        const calls = await trip(start);
        const base = globalThis.fetch;
        vi.stubGlobal('fetch', vi.fn((url) => base(url.replace('/stations/5492.05/hours', '/stations/6364.07/hours'))));
        const card = await inspect('end');
        expect(card.getByText('Dock here')).toBeTruthy();
        // The trip's own odds, for when you get there: not a walk from where you are now.
        expect(card.getByText('2 min walk from dock · likely a dock is open (~81%)')).toBeTruthy();
        expect(travel(card, 'Washington Pl & Greene St')).toBe('bicycling');
        expect(await card.findByText(/~\d+ min if full/)).toBeTruthy();
        expect(calls.length).toBeGreaterThan(0);
        expect([mode(), kept()]).toEqual([['Park'], start]);
        fireEvent.click(pill('Get a bike'));
        expect(ebikeSwitch().getAttribute('aria-checked')).toBe('true');
      });

      it('says nothing of a dropoff\'s odds when the trip had none, least of all from where you are', async () => {
        const known = PLAN.best.end.chance;
        PLAN.best.end.chance = null;
        try {
          await trip('dock');
          const card = await inspect('end');
          expect(card.getByText('Dock here')).toBeTruthy();
          expect(card.queryByText(/away|walk/)).toBeNull();
        } finally { PLAN.best.end.chance = known; }
      });

      describe('once you look away from a dropoff', () => {
        const NAME = 'Washington Pl & Greene St';
        // Live, the same dock is half a mile off and likely to fill; the trip said 8 in 10.
        const low = station({ station: NAME, station_id: '5492.05', distance_m: 800, walk_min: 10, bikes: 12, ebikes: 5, open_docks: 9,
          status: 'available', chance: 0.3, wait_min: 12, expected_min: 18, lat: 40.7318, lng: -73.9963, verdict: { tone: 'skip', text: 'Unlikely' } });
        const TRIP = '2 min walk from dock · likely a dock is open (~81%)';
        const LIVE_ODDS = '0.5 mi away · low: ~30% chance of a dock';
        const sheet = () => within(screen.getByRole('region', { name: `At ${NAME}` }));
        const better = () => screen.queryByRole('region', { name: 'This station or a better bet' });
        const dropoff = async (before = () => {}) => {
          await trip('dock');
          const base = globalThis.fetch;
          vi.stubGlobal('fetch', vi.fn(async (url) => {
            const u = new URL(url, 'https://site.test');
            return u.pathname === '/bikes/wait'
              ? { ok: true, status: 200, json: async () => ({ ...WAIT, need: u.searchParams.get('need'), stations: [low, WAIT.best] }) } : base(url);
          }));
          await before();
          const card = await inspect('end');
          expect(card.getByText('Dock here')).toBeTruthy();
          expect(card.getByText(TRIP)).toBeTruthy();
          // The live answer is in, and still does not speak over the trip's.
          await act(async () => {});
          expect([sheet().queryByText(TRIP) != null, better()]).toEqual([true, null]);
        };
        const expectLive = async (text = LIVE_ODDS) => {
          expect(await screen.findByText(text)).toBeTruthy();
          expect(screen.queryByText(TRIP)).toBeNull();
          expect(within(better()).getByRole('heading', { name: 'Safer: W 37 St & Broadway' })).toBeTruthy();
        };

        it('answers live when it is closed and opened again from the Park list', async () => {
          await dropoff();
          fireEvent.click(sheet().getByRole('button', { name: 'Close' }));
          expect(mode()).toEqual(['Park']);
          fireEvent.click(await screen.findByText(NAME, { selector: '.bk-station b' }));
          await screen.findByRole('region', { name: `At ${NAME}` });
          await expectLive();
        });

        it('answers live after a change of mode, even back on Park', async () => {
          await dropoff();
          fireEvent.click(pill('Get a bike'));
          expect(screen.queryByText(TRIP)).toBeNull();
          fireEvent.click(pill('Park'));
          await expectLive();
        });

        it('answers live when the same station is searched for', async () => {
          await dropoff();
          const search = screen.getByLabelText('Search an address, place or station');
          fireEvent.change(search, { target: { value: 'washington greene' } });
          fireEvent.click(await result(NAME));
          expect(screen.queryByText(TRIP)).toBeNull();
          await expectLive('10 min walk from dock · low: ~30% chance of a dock');
        });

        it('answers live from where you are after leaving a searched place', async () => {
          await dropoff(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Close trip planner' }));
            const search = await screen.findByLabelText('Search an address, place or station');
            fireEvent.change(search, { target: { value: '350 5th' } });
            fireEvent.click(await result('350 5th Avenue'));
            fireEvent.click(screen.getByRole('button', { name: 'Trip to Home' }));
            await tripLeg('end');
          });
          fireEvent.click(document.querySelector('.bk-map2__controls .bk-locate'));
          expect(screen.queryByText(TRIP)).toBeNull();
          await expectLive();
        });
      });

      it('goes back to Park after changing the bike for the trip', async () => {
        await trip('dock');
        fireEvent.click(ebikeSwitch());
        expect(ebikeSwitch().getAttribute('aria-checked')).toBe('false');
        fireEvent.click(screen.getByRole('button', { name: 'Close trip planner' }));
        expect([mode(), kept()]).toEqual([['Park'], 'dock']);
        fireEvent.click(pill('Get a bike'));
        expect(ebikeSwitch().getAttribute('aria-checked')).toBe('false');
      });
    });

    it('keeps e-bikes on when a shared e-bike trip opens one of its stations', async () => {
      byNeed();
      window.history.replaceState({}, '', '/bikes?tab=plan&from=40.75021,-73.99161,Start&to=40.7546,-73.9876,End&ebike=1');
      open();
      fireEvent.click((await screen.findByText('W 37 St & Broadway', { selector: '.bk-step--start b' })).closest('button'));
      expect([mode(), ebikeSwitch().getAttribute('aria-checked'), kept()]).toEqual([['Get a bike'], 'true', null]);
    });
  });

  it('offers the other kind of bike beside the pick', async () => {
    const calls = api();
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const u = new URL(url);
      if (u.pathname !== '/bikes/wait' || u.searchParams.get('need') !== 'ebike') return base(url);
      calls.push(url);
      return { ok: true, status: 200, json: async () => ({ ...WAIT, need: 'ebike' }) };
    }));
    open();
    const other = await screen.findByRole('button', { name: /E-bike instead/ });
    expect(other.textContent).toBe('E-bike instead4 at W 37 St & Broadway\u00a0· high chance an e-bike is there7 min');
    tap(other);
    expect(ebikeSwitch().getAttribute('aria-checked')).toBe('true');
    expect(taps).toBe(1);
  });

  it('shows a station\'s day by hour, Monday against Friday and rain in one to three taps, on the map', async () => {
    api();
    open();
    tap(await screen.findByRole('button', { name: 'Inspect' }));
    const card = within(await screen.findByRole('region', { name: 'At W 37 St & Broadway' }));
    // One tap: today by the hour, the week and the weather.
    expect(await card.findByRole('slider', { name: /^Hour of/ })).toBeTruthy();
    expect(card.getAllByRole('tab')).toHaveLength(7);
    expect(card.getByRole('region', { name: 'Typical week' })).toBeTruthy();
    expect(taps).toBe(1);
    tap(card.getByRole('tab', { name: /^Monday/ }));
    expect(card.getByText('Busiest 8–9 AM (~18 rides/hr) · drains mornings')).toBeTruthy();
    expect(taps).toBe(2);
    fireEvent.click(card.getByTitle('Mon 8 AM: 18 rides/hr, draining'));
    const readout = () => document.querySelector('.bk-tod__readout p').textContent;
    expect(readout()).toContain('draining (4 in, 14 out)');
    fireEvent.click(card.getByRole('tab', { name: /^Friday/ }));
    expect(card.getByText('Busiest 6–7 PM (~13 rides/hr) · drains evenings')).toBeTruthy();
    expect(card.queryByText(/8–9 AM/)).toBeNull();
    expect(readout()).toContain('Fri 8 AM');
    expect(readout()).toContain('steady (4 in, 4 out)');
    tap(card.getByRole('button', { name: 'Rain' }));
    expect(card.getByText('Rain · 57% fewer rides (~2.3× waits)')).toBeTruthy();
    expect(taps).toBe(3);
    expect(screen.getByRole('tab', { name: 'Map' }).getAttribute('aria-selected')).toBe('true');
  });

  it('keeps the day, hour and weather for a station while the mode changes', async () => {
    api();
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url) => (url.includes('/bikes/options')
      ? { ok: true, status: 200, json: async () => ({ ...OPTIONS, need: new URL(url).searchParams.get('need') }) } : base(url))));
    open();
    tap(await screen.findByRole('button', { name: 'Inspect' }));
    fireEvent.click(await screen.findByTitle('Mon 8 AM: 18 rides/hr, draining'));
    fireEvent.click(screen.getByRole('button', { name: 'Rain' }));
    const shown = () => [document.querySelector('.bk-tod__readout p').textContent, document.querySelector('.bk-hours__badge')?.textContent];
    const before = shown();
    expect(before[0]).toMatch(/Mon 8 AM(?: \(now\))? · ~35 min if empty/);
    // E-bike on, Park, back to the e-bike, E-bike off.
    for (const [press, wait] of [[ebikeSwitch, '~35 min if empty (any bike)'], [() => pill('Park'), '~10 min if full'],
      [() => pill('Get a bike'), '~35 min if empty (any bike)'], [ebikeSwitch, '~35 min if empty']]) {
      const asked = fetch.mock.calls.length;
      fireEvent.click(press());
      await waitFor(() => expect(fetch.mock.calls.slice(asked).some(([url]) => url.includes('/hours'))).toBe(true));
      await waitFor(() => expect(shown()).toEqual([before[0].replace('~35 min if empty', wait), before[1]]));
    }
    fireEvent.click(within(screen.getByRole('region', { name: 'At W 37 St & Broadway' })).getByRole('button', { name: 'Close' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect' }));
    await screen.findByRole('slider', { name: /^Hour of/ });
    expect(shown()).toEqual(before);
  });

  it('still shows typical hours when Citi Bike\'s live feed is down', async () => {
    api();
    const up = fetch;
    vi.stubGlobal('fetch', vi.fn(async (url) => (url.includes('/bikes/options')
      ? { ok: false, status: 503, json: async () => ({ detail: 'Live Citi Bike dock data is unavailable. Try again in a minute.' }) } : up(url))));
    open();
    tap(await screen.findByRole('button', { name: 'Inspect' }));
    const card = within(await screen.findByRole('region', { name: 'At W 37 St & Broadway' }));
    expect(card.getByRole('alert').textContent).toContain('Live Citi Bike dock data is unavailable');
    expect(await card.findByRole('slider', { name: /^Hour of/ })).toBeTruthy();
    fireEvent.click(card.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('region', { name: 'At W 37 St & Broadway' })).toBeNull();
  });

  it('opens a station in citywide Explore in two taps and comes back to it', async () => {
    api();
    open();
    tap(await screen.findByRole('button', { name: 'Inspect' }));
    tap(await screen.findByRole('button', { name: 'Citywide Explore' }));
    expect(await screen.findByRole('heading', { name: 'W 37 St & Broadway' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('tab', { name: /^Monday/ }));
    // The map keeps the same station open behind Explore.
    const panel = within(screen.getByRole('heading', { name: 'W 37 St & Broadway' }).closest('section'));
    expect(panel.getByText('Busiest 8–9 AM (~18 rides/hr) · drains mornings')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Weekday' }).getAttribute('aria-selected')).toBe('true');
    expect(taps).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: /Back to map/ }));
    expect(await screen.findByRole('region', { name: 'At W 37 St & Broadway' })).toBeTruthy();
  });

  it('stops setting Home when a Maps link is pasted', async () => {
    api();
    open();
    await screen.findByRole('article');
    tap(screen.getByRole('button', { name: 'Set Home / Work' }));
    fireEvent.paste(await screen.findByLabelText('Home address or station'), { clipboardData: { getData: () => 'https://maps.app.goo.gl/short123' } });
    expect(await tripLeg('start')).toContain('W 37 St & Broadway');
    fireEvent.click(screen.getByRole('button', { name: 'Close trip planner' }));
    expect(await screen.findByLabelText('Search an address, place or station')).toBeTruthy();
    expect(screen.queryByText('Setting Home')).toBeNull();
    expect(window.localStorage.getItem('cozy-bikes.saved')).toBeNull();
  });

  it('says what a lowered trip panel is waiting for', async () => {
    api();
    const base = globalThis.fetch;
    let settle;
    vi.stubGlobal('fetch', vi.fn((url) => (new URL(url, 'https://site.test').pathname === '/bikes/plan'
      ? new Promise((resolve) => { settle = resolve; }) : base(url))));
    window.localStorage.setItem('cozy-bikes.saved', JSON.stringify({ home: HOME }));
    open();
    await screen.findByRole('article');
    tap(screen.getByRole('button', { name: 'Trip to Home' }));
    const handle = screen.getByRole('button', { name: 'Raise the panel' });
    fireEvent.click(handle, { detail: 0 });
    fireEvent.click(handle, { detail: 0 });
    const peek = () => document.querySelector('.bk-sheet2__peek').textContent;
    expect(peek()).toBe('Plan a tripFinding route…');
    settle({ ok: false, status: 503, json: async () => ({ detail: 'Live Citi Bike dock data is unavailable.' }) });
    await waitFor(() => expect(peek()).toBe('Plan a tripLive Citi Bike dock data is unavailable.'));
  });

  it('turns a pasted Maps link into a trip', async () => {
    api();
    open();
    await screen.findByRole('article');
    fireEvent.paste(screen.getByLabelText('Search an address, place or station'), { clipboardData: { getData: () => 'https://maps.app.goo.gl/short123' } });
    expect(await tripLeg('start')).toContain('W 37 St & Broadway');
    expect(taps).toBe(0);
  });
});

describe('live location', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.clear();
    window.history.replaceState({}, '', '/bikes');
  });

  // The API answers only when told to, and the watch reports a step only when told to.
  const walkAbout = () => {
    api();
    const base = globalThis.fetch;
    const held = [];
    let hold = false;
    vi.stubGlobal('fetch', vi.fn((url) => (hold && /\/bikes\/(wait|plan)/.test(url)
      ? new Promise((resolve) => { held.push({ url, answer: () => base(url).then(resolve) }); }) : base(url))));
    let step;
    vi.stubGlobal('navigator', {
      geolocation: { getCurrentPosition: (ok) => ok({ coords: START }), watchPosition: (ok) => { step = ok; return 1; }, clearWatch: () => {} },
      permissions: { query: async () => ({ state: 'granted' }) },
    });
    window.localStorage.setItem('cozy-bikes.saved', JSON.stringify({ home: HOME }));
    view();
    return {
      held,
      watch: async () => {
        fireEvent.click(document.querySelector('.bk-map2__controls .bk-locate'));
        await waitFor(() => expect(step).toBeTruthy());
        hold = true;
      },
      // About a meter north each time.
      move: (n) => act(() => step({ coords: { latitude: START.latitude + n * 1e-5, longitude: START.longitude } })),
    };
  };

  it('keeps the best pick on screen through every GPS fix, and drops it for a new place', async () => {
    const { held, watch, move } = walkAbout();
    const pick = () => screen.queryByRole('article', { name: 'Best to get a bike: W 37 St & Broadway' });
    await waitFor(() => expect(pick()).toBeTruthy());
    await watch();
    for (let n = 1; n <= 8; n += 1) {
      move(n);
      expect(pick()).toBeTruthy();
      expect(screen.queryByText('Checking stations…')).toBeNull();
      expect(held.some(({ url }) => url.includes(`lat=${(START.latitude + n * 1e-5).toFixed(5)}&`))).toBe(true);
      if (n % 3 === 0) await act(async () => { await held[n - 1].answer(); });
      expect(pick()).toBeTruthy();
    }
    fireEvent.click(pill('Park'));
    expect(pick()).toBeNull();
    fireEvent.click(pill('Get a bike'));
    await act(async () => { await Promise.all(held.map((h) => h.answer())); });
    await waitFor(() => expect(pick()).toBeTruthy());
    const search = screen.getByLabelText('Search an address, place or station');
    fireEvent.change(search, { target: { value: '37 broad' } });
    fireEvent.click(await result('W 37 St & Broadway'));
    expect(pick()).toBeNull();
  });

  it('keeps the trip and the chosen dock pair through GPS fixes', async () => {
    const { held, watch, move } = walkAbout();
    await screen.findByRole('article');
    await watch();
    fireEvent.click(screen.getByRole('button', { name: 'Trip to Home' }));
    // With no start picked, the trip starts from wherever you are now.
    fireEvent.click(screen.getByRole('button', { name: 'Clear From' }));
    await act(async () => { await Promise.all(held.map((h) => h.answer())); });
    const pair = () => screen.queryByText('W 31 St & 7 Ave → Washington Pl & Greene St')?.closest('button');
    await waitFor(() => expect(pair()).toBeTruthy());
    fireEvent.click(pair());
    for (let n = 1; n <= 3; n += 1) {
      move(n);
      expect(held.at(-1).url).toContain(`/plan?from_lat=${(START.latitude + n * 1e-5).toFixed(5)}&`);
      expect(pair().getAttribute('aria-pressed')).toBe('true');
    }
  });
});

describe('station search', () => {
  it('folds street words like the API', async () => {
    const { matches, searchWords } = await import('./PlaceSearch.jsx');
    expect(searchWords('West 31st Street & 7th Avenue')).toEqual(['w', '31', 'st', '&', '7', 'ave']);
    expect(matches('W 31 St & 7 Ave', searchWords('west 31st 7th avenue'))).toBe(true);
    expect(matches('Henry Hudson Pkwy E & W 231 St', searchWords('31'))).toBe(false);
  });
});

describe('report age', () => {
  it('reads minutes, hours, then over a day', async () => {
    const { reportedLabel } = await import('./NearMe.jsx');
    expect([30, 140, 3 * 3600, 1783000000].map(reportedLabel)).toEqual(
      ['Reported just now', 'Reported 2 min ago', 'Reported 3 hours ago', 'No report in over a day']);
  });
});

describe('home screen app icon and manifest', () => {
  it('uses the home-page bike logo for apple-touch-icon, favicon, title, and manifest, then restores on unmount', () => {
    const icon = document.createElement('link');
    icon.rel = 'apple-touch-icon';
    icon.setAttribute('href', '/apple-touch-icon.png');
    const favicon = document.createElement('link');
    favicon.rel = 'icon';
    favicon.type = 'image/svg+xml';
    favicon.setAttribute('href', '/favicon.svg');
    const titleMeta = document.createElement('meta');
    titleMeta.name = 'apple-mobile-web-app-title';
    titleMeta.setAttribute('content', 'Cozy Commons');
    document.head.append(icon, favicon, titleMeta);
    const prevTitle = document.title;
    try {
      const { unmount } = view();
      expect(document.head.querySelectorAll('link[rel="apple-touch-icon"]')).toHaveLength(1);
      expect(icon.getAttribute('href')).toBe('/bikes-icon-180.png');
      expect(favicon.getAttribute('href')).toBe('/bikes-icon.svg');
      expect(document.head.querySelector('link[rel="manifest"]')?.getAttribute('href')).toBe('/bikes.webmanifest');
      expect(titleMeta.getAttribute('content')).toBe('Bikes');
      expect(document.title).toBe('Cozy Bikes');
      unmount();
      expect(icon.getAttribute('href')).toBe('/apple-touch-icon.png');
      expect(favicon.getAttribute('href')).toBe('/favicon.svg');
      expect(titleMeta.getAttribute('content')).toBe('Cozy Commons');
      expect(document.title).toBe(prevTitle);
    } finally {
      icon.remove();
      favicon.remove();
      titleMeta.remove();
    }
  });
});
