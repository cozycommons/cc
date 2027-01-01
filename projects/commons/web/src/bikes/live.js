import { useCallback, useEffect, useRef, useState } from 'react';
import { getUrl } from '../api.js';

export const REFRESH_MS = 60000;
const RECENTS_KEY = 'cozy-bikes.recents';
const SAVED_KEY = 'cozy-bikes.saved';
const MAX_RECENTS = 5;
const LAST_SPOT = 'cozy-bikes.lastSpot';
const GEO = 'cozy-bikes.geo';

export const inServiceArea = (spot) => Number.isFinite(spot?.lat) && Number.isFinite(spot?.lng)
  && spot.lat >= 40.45 && spot.lat <= 40.95 && spot.lng >= -74.30 && spot.lng <= -73.70;

export function rememberSpot(spot) {
  if (!inServiceArea(spot)) return;
  const { lat, lng } = spot;
  try { localStorage.setItem(LAST_SPOT, JSON.stringify({ lat, lng })); } catch { /* storage blocked */ }
}

export function rememberedSpot(home) {
  try {
    const spot = JSON.parse(localStorage.getItem(LAST_SPOT));
    if (inServiceArea(spot)) return spot;
  } catch { /* storage blocked or corrupt */ }
  return inServiceArea(home) ? home : null;
}

function geoOptIn(enabled) {
  try {
    if (enabled) localStorage.setItem(GEO, '1');
    else localStorage.removeItem(GEO);
  } catch { /* storage blocked */ }
}

export async function getJson(path, params = {}) {
  const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== ''));
  const response = await fetch(`${getUrl()}/bikes/${path}${query.size ? `?${query}` : ''}`);
  if (response.status === 422 && path !== 'resolve-map-link') throw new Error('That place is outside the Citi Bike area.');
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error((typeof body?.detail === 'string' && body.detail) || 'Could not reach Citi Bike. Try again.');
  return body;
}

// Where a question is asked from. You are one place however far you walk, so a live GPS fix
// refreshes the answer instead of clearing it.
export const spotKey = (place) => (!place ? null : place.kind === 'you' ? 'you' : `${place.lat},${place.lng}`);

// Compact URL encoding for shareable trip endpoints: "40.74964,-73.98805,6 Ave & W 34 St".
export function encodePlaceParam(place) {
  if (!place || !Number.isFinite(place.lat) || !Number.isFinite(place.lng)) return null;
  const lat = Number(place.lat.toFixed(5));
  const lng = Number(place.lng.toFixed(5));
  return place.name ? `${lat},${lng},${place.name}` : `${lat},${lng}`;
}

export function decodePlaceParam(raw) {
  if (!raw) return null;
  const parts = raw.split(',');
  if (parts.length < 2) return null;
  const lat = Number(parts[0]);
  const lng = Number(parts[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const name = parts.slice(2).join(',').trim() || 'Pinned place';
  return { name, lat, lng };
}

// Location from ?lat=&lng= (shareable links), else browser geolocation.
// Auto-locates silently on load when permission is already granted, and supports live watchPosition.
export function useGeo() {
  const [state, setState] = useState(() => {
    const query = new URLSearchParams(window.location.search);
    const lat = Number(query.get('lat')), lng = Number(query.get('lng'));
    return inServiceArea({ lat, lng })
      ? { status: 'ready', lat, lng } : { status: 'idle' };
  });
  const [watching, setWatching] = useState(false);
  const watchId = useRef(null);

  const stopWatch = useCallback(() => {
    if (watchId.current != null && navigator.geolocation?.clearWatch) {
      navigator.geolocation.clearWatch(watchId.current);
      watchId.current = null;
    }
    setWatching(false);
  }, []);

  const success = useCallback(({ coords }) => {
    const spot = { lat: Number(coords.latitude.toFixed(5)), lng: Number(coords.longitude.toFixed(5)) };
    if (!inServiceArea(spot)) {
      setState({ status: 'error', message: 'Outside the Citi Bike area. Search above.' });
      return;
    }
    geoOptIn(true);
    rememberSpot(spot);
    setState({ status: 'ready', ...spot });
  }, []);

  const failure = useCallback((error) => {
    const denied = error?.code === 1;
    if (denied) geoOptIn(false);
    setState({ status: 'error', message: denied
      ? 'Location is off. Enable it in your browser settings, or search above.'
      : 'Could not get your location. Try again or search above.' });
  }, []);

  const locate = useCallback(() => {
    if (!navigator.geolocation) {
      setState({ status: 'error', message: 'This browser has no location access.' });
      return;
    }
    setState((s) => ({ ...s, status: s.lat != null ? 'ready' : 'locating' }));
    navigator.geolocation.getCurrentPosition(success, failure,
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
  }, [success, failure]);

  const startWatch = useCallback(() => {
    if (!navigator.geolocation) {
      setState({ status: 'error', message: 'This browser has no location access.' });
      return;
    }
    if (typeof navigator.geolocation.watchPosition !== 'function') {
      locate();
      return;
    }
    if (watchId.current != null) return;
    setWatching(true);
    setState((s) => ({ ...s, status: s.lat != null ? 'ready' : 'locating' }));
    watchId.current = navigator.geolocation.watchPosition(success, (error) => {
      stopWatch();
      failure(error);
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 });
  }, [locate, stopWatch, success, failure]);

  // Safari can report prompt or omit the permissions API even after a successful fix.
  useEffect(() => {
    if (state.status !== 'idle' || !navigator.geolocation) return undefined;
    let active = true;
    const revisit = async () => {
      let permission;
      try { permission = (await navigator.permissions?.query({ name: 'geolocation' }))?.state; } catch { /* unsupported */ }
      if (!active) return;
      if (permission === 'denied') {
        geoOptIn(false);
        return;
      }
      let optedIn = false;
      try { optedIn = localStorage.getItem(GEO) === '1'; } catch { /* storage blocked */ }
      if (permission === 'granted' || optedIn) locate();
    };
    revisit();
    return () => { active = false; };
  }, [state.status, locate]);

  useEffect(() => stopWatch, [stopWatch]);

  return [state, locate, { watching, startWatch, stopWatch }];
}

// Fetch with `params`, then again every minute while the page is visible.
// `refresh()` fetches now. A failed fetch keeps the last data, marked status 'error'.
// Data only ever answers the question it was fetched for: once `question` (by default
// `params`) changes, the old answer is gone, not stale. Pass a narrower `question` for
// params that change without changing what is asked. Those can change faster than answers
// come back (live GPS), so each answer shows as it lands unless a later one already has.
export function usePolling(path, params, enabled = true, question = params) {
  const [state, setState] = useState({ status: 'idle' });
  const [nonce, setNonce] = useState(0);
  const key = JSON.stringify(params);
  const asked = JSON.stringify(question);
  const sent = useRef(0);
  useEffect(() => {
    if (!enabled) return undefined;
    const load = async () => {
      const call = ++sent.current;
      setState((s) => (s.asked === asked && s.data ? { ...s, status: 'refreshing' } : { asked, status: 'loading' }));
      try {
        const data = await getJson(path, JSON.parse(key));
        const newest = call === sent.current;
        setState((s) => (s.asked !== asked || call < (s.call ?? 0) ? s
          : { asked, status: newest || s.status === 'error' ? 'ready' : 'refreshing', data, at: Date.now(), call }));
      } catch (error) {
        if (call === sent.current) setState((s) => (s.asked === asked ? { ...s, status: 'error', message: error.message } : s));
      }
    };
    const tick = () => { if (document.visibilityState !== 'hidden') load(); };
    load();
    const timer = setInterval(tick, REFRESH_MS);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [path, key, asked, enabled, nonce]);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  return { ...(state.asked === asked ? state : { status: enabled ? 'loading' : 'idle' }), refresh };
}

// The current time, re-read every `ms`, so "checked 20 s ago" keeps counting.
export function useNow(ms = 5000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

// Recent searched places & stations stored locally for one-tap reuse.
export function useRecents() {
  const [recents, setRecents] = useState(() => {
    try {
      const raw = window.localStorage.getItem(RECENTS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.slice(0, MAX_RECENTS) : [];
    } catch {
      return [];
    }
  });
  const addRecent = useCallback((place) => {
    if (!place || !place.name || place.kind === 'you' || place.kind === 'pin') return;
    rememberSpot(place);
    setRecents((prev) => {
      const clean = {
        name: place.name,
        lat: place.lat,
        lng: place.lng,
        ...(place.station ? { station: place.station } : {}),
        ...(place.detail ? { detail: place.detail } : {}),
      };
      const next = [clean, ...prev.filter((item) => item.name !== clean.name || item.lat !== clean.lat || item.lng !== clean.lng)].slice(0, MAX_RECENTS);
      try { window.localStorage.setItem(RECENTS_KEY, JSON.stringify(next)); } catch { /* storage blocked */ }
      return next;
    });
  }, []);
  return [recents, addRecent];
}

// Pinned Home & Work shortcuts stored locally for one-tap commutes.
export function useSavedPlaces() {
  const [saved, setSaved] = useState(() => {
    try {
      const raw = window.localStorage.getItem(SAVED_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  });
  const savePlace = useCallback((slot, place) => {
    if (slot !== 'home' && slot !== 'work') return;
    if (slot === 'home') rememberSpot(place);
    setSaved((prev) => {
      const next = { ...prev };
      if (!place) {
        delete next[slot];
      } else {
        next[slot] = {
          name: place.name,
          lat: place.lat,
          lng: place.lng,
          ...(place.station ? { station: place.station } : {}),
        };
      }
      try { window.localStorage.setItem(SAVED_KEY, JSON.stringify(next)); } catch { /* storage blocked */ }
      return next;
    });
  }, []);
  return [saved, savePlace];
}

// Deep-link to Apple Maps on iOS/iPadOS or Google Maps elsewhere.
export function mapsDirectionsUrl(to, { from = null, mode = 'walking' } = {}) {
  const dest = `${to.lat},${to.lng}`;
  const isAppleTouch = typeof navigator !== 'undefined' && /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
  if (isAppleTouch) {
    const dirflg = mode === 'bicycling' ? 'b' : 'w';
    const params = new URLSearchParams({ daddr: dest, dirflg });
    if (from) params.set('saddr', `${from.lat},${from.lng}`);
    return `https://maps.apple.com/?${params}`;
  }
  const params = new URLSearchParams({ api: '1', destination: dest, travelmode: mode });
  if (from) params.set('origin', `${from.lat},${from.lng}`);
  return `https://www.google.com/maps/dir/?${params}`;
}

// A chance as people say it, matching the API's wording: "about 7 in 10".
const tenths = (p) => (p >= 0.95 ? 10 : p < 0.05 ? 0 : Math.min(9, Math.max(1, Math.round(p * 10))));
export const odds = (p) => {
  if (p == null) return null;
  const n = tenths(p);
  return n === 10 ? 'very likely' : n === 0 ? 'very unlikely' : `about ${n} in 10`;
};
// Minutes up to an hour and a half, then hours to the nearest half: "12 min", "3.5 hr".
export const mins = (m) => (m == null ? '—' : m > 90 ? `${Math.round(m / 30) / 2} hr` : `${Math.max(1, Math.round(m))} min`);

// Minutes until you have a bike or dock at a station, or null when nobody can say. The API ranks
// an empty station that rarely refills as if it took an hour; that is a cost, not an estimate.
export function totalMin(station) {
  const gone = station.status === 'empty' || station.status === 'full';
  return gone && station.wait_min == null ? null : station.expected_min ?? null;
}

// The parts of a time, rounded so they never add up to more than the total beside them. Under
// half a minute, or rounded away to fit, a part is "<1 min".
export function legs(parts, total) {
  const shown = parts.map((m) => Math.round(m));
  const limit = total == null ? Infinity : Math.max(1, Math.round(total));
  while (shown.reduce((sum, m) => sum + m, 0) > limit) {
    const over = shown.map((m, i) => (m > 0 ? m - parts[i] : -Infinity));
    shown[over.indexOf(Math.max(...over))] -= 1;
  }
  return shown.map((m) => (m < 1 ? '<1 min' : mins(m)));
}

// Meters as a New Yorker reads them: "250 ft", then "0.2 mi".
export function distance(m) {
  if (m == null) return '—';
  const feet = Math.max(50, Math.round((m * 3.28084) / 50) * 50);
  return feet < 1000 ? `${feet} ft` : `${(m / 1609.344).toFixed(1)} mi`;
}

// How far a station is, in words. Looking for a dock from the saddle nobody walks, so it is a
// distance; around a destination, the walk is the one left after you park.
export function wayTo(station, need, fromYou) {
  if (need !== 'dock') return `${mins(station.walk_min)} walk`;
  return fromYou ? `${distance(station.distance_m)} away` : `${mins(station.walk_min)} walk from dock`;
}

// The one figure for a station: minutes in all, or how far to ride when a dock is open there now.
export function reach(station, need, fromYou) {
  const total = totalMin(station);
  if (need !== 'dock' || !fromYou) return mins(total);
  if (station.status !== 'empty' && station.status !== 'full') return distance(station.distance_m);
  return total == null ? '—' : `Wait ~${mins(total)}`;
}

// Whether `a` beats `b` as shown on screen; an unknown time never wins or loses.
export const isFaster = (a, b) => a != null && b != null && Math.max(1, Math.round(a)) < Math.max(1, Math.round(b));
export const isSafer = (a, b) => a?.chance != null && b?.chance != null && tenths(a.chance) > tenths(b.chance);

// Some stations send report times near 1970, so long silences read as "over a day".
export function reportedLabel(s) {
  if (s == null) return null;
  if (s < 90) return 'Reported just now';
  if (s < 5400) return `Reported ${Math.round(s / 60)} min ago`;
  if (s < 172800) return `Reported ${Math.round(s / 3600)} hours ago`;
  return 'No report in over a day';
}
