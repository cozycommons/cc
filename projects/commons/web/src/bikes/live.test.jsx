import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { distance, isFaster, isSafer, legs, mins, spotKey, totalMin, useGeo, usePolling, useSavedPlaces, rememberedSpot, rememberSpot } from './live.js';

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

// Every request waits until the test answers it.
let requests;
const answer = (i, body, ok = true) => act(async () => {
  requests[i].resolve({ ok, status: ok ? 200 : 503, json: async () => body });
});
const poll = (params, question) => renderHook(
  (props) => usePolling('wait', props.params, true, props.question), { initialProps: { params, question } },
);

describe('usePolling', () => {
  beforeEach(() => {
    requests = [];
    vi.stubGlobal('fetch', vi.fn((url) => new Promise((resolve) => { requests.push({ url, resolve }); })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('drops the old mode\'s answer as soon as the mode changes', async () => {
    const { result, rerender } = poll({ lat: 1, need: 'bike' });
    expect(result.current.status).toBe('loading');
    await answer(0, { need: 'bike' });
    expect(result.current.data).toEqual({ need: 'bike' });
    rerender({ params: { lat: 1, need: 'dock' } });
    expect(result.current).toMatchObject({ status: 'loading' });
    expect(result.current.data).toBeUndefined();
    await answer(1, { need: 'dock' });
    expect(result.current.data).toEqual({ need: 'dock' });
  });

  it('ignores an old destination\'s answer that arrives late', async () => {
    const { result, rerender } = poll({ to: 'a' });
    rerender({ params: { to: 'b' } });
    await answer(0, { to: 'a' });
    expect(result.current.data).toBeUndefined();
    await answer(1, { to: 'b' });
    expect(result.current.data).toEqual({ to: 'b' });
  });

  it('shows the error, not the old answer, when the new question fails', async () => {
    const { result, rerender } = poll({ to: 'a' });
    await answer(0, { to: 'a' });
    rerender({ params: { to: 'b' } });
    await answer(1, { detail: 'Citi Bike is down.' }, false);
    expect(result.current).toMatchObject({ status: 'error', message: 'Citi Bike is down.' });
    expect(result.current.data).toBeUndefined();
  });

  it('keeps the answer through a refresh of the same question, and when that fails', async () => {
    const { result } = poll({ to: 'a' });
    await answer(0, { to: 'a' });
    act(() => result.current.refresh());
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(result.current).toMatchObject({ status: 'refreshing', data: { to: 'a' } });
    await answer(1, {}, false);
    expect(result.current).toMatchObject({ status: 'error', data: { to: 'a' } });
  });

  it('fetches again but keeps the answer when only a detail outside the question changes', async () => {
    const { result, rerender } = poll({ to: 'a', depart: '10:00' }, { to: 'a', leave: 30 });
    await answer(0, { to: 'a' });
    rerender({ params: { to: 'a', depart: '10:01' }, question: { to: 'a', leave: 30 } });
    expect(requests).toHaveLength(2);
    expect(result.current.data).toEqual({ to: 'a' });
    rerender({ params: { to: 'a', depart: '10:31' }, question: { to: 'a', leave: 60 } });
    expect(result.current.data).toBeUndefined();
  });

  it('shows each answer as it lands while the details move faster than the API', async () => {
    const question = { from: 'you' };
    const { result, rerender } = poll({ lat: 1 }, question);
    rerender({ params: { lat: 2 }, question });
    rerender({ params: { lat: 3 }, question });
    // The first answer is already old, but it is the best there is.
    await answer(0, { lat: 1 });
    expect(result.current).toMatchObject({ status: 'refreshing', data: { lat: 1 } });
    await answer(2, { lat: 3 });
    expect(result.current).toMatchObject({ status: 'ready', data: { lat: 3 } });
    // An answer overtaken by a later one never comes back.
    await answer(1, { lat: 2 });
    expect(result.current).toMatchObject({ status: 'ready', data: { lat: 3 } });
  });

  it('asks from one place for as long as it is you', () => {
    expect([{ kind: 'you', lat: 1, lng: 2 }, { kind: 'you', lat: 3, lng: 4 }, { lat: 1, lng: 2 }, null].map(spotKey)).toEqual(['you', 'you', '1,2', null]);
  });
});

describe('times', () => {
  it('says long waits in hours', () => {
    expect([null, 0.2, 12.4, 90, 91, 120, 210, 418].map(mins)).toEqual(
      ['—', '1 min', '12 min', '90 min', '1.5 hr', '2 hr', '3.5 hr', '7 hr']);
  });

  it('has no total for a station that rarely refills, and never ranks an unknown time', () => {
    expect(totalMin({ status: 'empty', wait_min: null, expected_min: 60 })).toBeNull();
    expect(totalMin({ status: 'closed', wait_min: null, expected_min: null })).toBeNull();
    expect(totalMin({ status: 'available', wait_min: null, expected_min: 6 })).toBe(6);
    expect([isFaster(6, 13), isFaster(6.1, 6.4), isFaster(6, null), isFaster(null, 6)]).toEqual([true, false, false, false]);
    expect([isSafer({ chance: 0.9 }, { chance: 0.4 }), isSafer({ chance: 0.4 }, { chance: 0.4 }),
      isSafer({ chance: 0.9 }, { chance: null })]).toEqual([true, false, false]);
    // Both read "about 4 in 10".
    expect([isSafer({ chance: 0.42 }, { chance: 0.38 }), isSafer({ chance: 0.96 }, { chance: 0.94 })]).toEqual([false, true]);
  });
});

describe('legs and distances', () => {
  it.each([
    [[0.4, 0.9], 1.3, ['<1 min', '1 min']], [[0.6, 0.6], 1.2, ['<1 min', '1 min']], [[0.3, 0.4], 0.7, ['<1 min', '<1 min']],
    [[1.6, 1.6], 3.2, ['1 min', '2 min']], [[3, 4], 9, ['3 min', '4 min']], [[0.6, 2], null, ['1 min', '2 min']],
  ])('%j of %s', (parts, total, shown) => expect(legs(parts, total)).toEqual(shown));

  it('gives feet up close, then miles', () => {
    expect([null, 5, 39, 76, 262, 300, 330, 3000].map(distance)).toEqual(['—', '50 ft', '150 ft', '250 ft', '850 ft', '0.2 mi', '0.2 mi', '1.9 mi']);
  });
});

describe('remembering a rider', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  const home = { lat: 40.72, lng: -73.95 };
  const fix = { coords: { latitude: 40.73, longitude: -73.96 } };

  it('validates the last spot and falls back to Home without inventing an origin', () => {
    localStorage.setItem('cozy-bikes.lastSpot', '{"lat":0,"lng":1}');
    expect(rememberedSpot(home)).toEqual(home);
    const { result } = renderHook(useSavedPlaces);
    act(() => result.current[1]('home', { ...home, name: 'Private' }));
    rememberSpot({ lat: NaN, lng: -74 });
    expect(rememberedSpot()).toEqual(home);
    expect(renderHook(useGeo).result.current[0].status).toBe('idle');
  });

  it.each([undefined, 'prompt', 'granted'])('relocates on revisit with permission %s', async (state) => {
    if (state !== 'granted') localStorage.setItem('cozy-bikes.geo', '1');
    const permissions = state && { query: async () => ({ state }) };
    vi.stubGlobal('navigator', { permissions, geolocation: { getCurrentPosition: (ok) => ok(fix) } });
    const { result } = renderHook(useGeo);
    await waitFor(() => expect(result.current[0].status).toBe('ready'));
    expect(localStorage.getItem('cozy-bikes.geo')).toBe('1');
    expect(rememberedSpot(home)).toEqual({ lat: 40.73, lng: -73.96 });
  });

  it('keeps the last NYC spot after an out-of-area GPS fix', async () => {
    rememberSpot(home);
    const getCurrentPosition = (ok) => ok({ coords: { latitude: 48.86, longitude: 2.35 } });
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition } });
    const { result } = renderHook(useGeo);
    await act(async () => result.current[1]());
    expect(result.current[0].status).toBe('error');
    expect(rememberedSpot()).toEqual(home);
  });

  it.each([2, 3])('distinguishes location error %s from denial', async (code) => {
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition: (ok, fail) => fail({ code }) } });
    const { result } = renderHook(useGeo);
    await act(async () => result.current[1]());
    expect(result.current[0].message).toBe('Could not get your location. Try again or search above.');
  });

  it('clears opt-in on denial and never asks again on a prompt revisit', async () => {
    localStorage.setItem('cozy-bikes.geo', '1');
    const getCurrentPosition = vi.fn((ok, fail) => fail({ code: 1 }));
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition } });
    const { result, unmount } = renderHook(useGeo);
    await waitFor(() => expect(result.current[0].message).toBe('Location is off. Enable it in your browser settings, or search above.'));
    expect(localStorage.getItem('cozy-bikes.geo')).toBeNull();
    unmount();
    renderHook(useGeo);
    await act(async () => {});
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
  });

  it('respects denied permission and persists watch fixes until revoked', async () => {
    localStorage.setItem('cozy-bikes.geo', '1');
    const getCurrentPosition = vi.fn();
    let deny;
    const watchPosition = (ok, fail) => { ok(fix); deny = fail; return 1; };
    vi.stubGlobal('navigator', { permissions: { query: async () => ({ state: 'denied' }) },
      geolocation: { getCurrentPosition, watchPosition, clearWatch: vi.fn() } });
    const { result } = renderHook(useGeo);
    await waitFor(() => expect(localStorage.getItem('cozy-bikes.geo')).toBeNull());
    expect(getCurrentPosition).not.toHaveBeenCalled();
    act(() => result.current[2].startWatch());
    expect(localStorage.getItem('cozy-bikes.geo')).toBe('1');
    expect(rememberedSpot().lat).toBe(40.73);
    act(() => deny({ code: 1 }));
    expect(localStorage.getItem('cozy-bikes.geo')).toBeNull();
  });
});
