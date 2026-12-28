import { getJson, inServiceArea } from './live.js';

const URL_RE = /https?:\/\/[^\s<>"]+/gi;
const COORD_RE = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;
const AT_RE = /@(-?\d+\.\d+),(-?\d+\.\d+)/;
const PIN_3D4D_RE = /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/g;
const WAYPOINT_1D2D_RE = /!1d(-?\d+\.\d+)!2d(-?\d+\.\d+)/g;
const CURRENT_LOC = new Set(['', 'my location', 'current location', 'your location']);

const SHORT_PATHS = new Map([
  ['maps.app.goo.gl', /^\/[\w-]{4,128}\/?$/],
  ['goo.gl', /^\/maps\/[\w-]{4,128}\/?$/],
  ['share.google', /^\/[\w-]{4,128}\/?$/],
  ['g.co', /^\/(?:kgs|maps)\/[\w-]{4,128}\/?$/],
  ['maps.apple', /^\/p\/[\w-]{4,128}\/?$/],
]);
const GOOGLE_HOSTS = new Set(['www.google.com', 'google.com', 'm.google.com', 'maps.google.com']);
const APPLE_HOSTS = new Set(['maps.apple.com']);

export function extractMapUrl(text) {
  const m = String(text || '').match(URL_RE);
  return m ? m[0].replace(/['".,);]+$/, '') : null;
}

function supportedUrl(text) {
  for (const match of String(text || '').match(URL_RE) ?? []) {
    const url = validateUrl(match.replace(/['".,);]+$/, ''));
    if (url) return url;
  }
  return null;
}

function validateUrl(raw) {
  try {
    const u = new URL(raw);
    const host = u.hostname;
    const [, authority, path] = raw.match(/^https?:\/\/([^/?#]+)([^?#]*)/i) ?? [];
    if (authority?.toLowerCase() !== host) return null;
    const short = SHORT_PATHS.get(host);
    const direct = APPLE_HOSTS.has(host) || host === 'maps.google.com'
      || (host === 'www.google.com' && path === '/search' && u.searchParams.get('q')?.trim())
      || (GOOGLE_HOSTS.has(host) && /^\/maps(?:\/|$)/.test(path));
    if (!(short ? short.test(path) : direct)) return null;
    u.protocol = 'https:';
    return u;
  } catch {
    return null;
  }
}

export const isMapLink = (text) => Boolean(supportedUrl(text));

function parseCoord(str) {
  const m = String(str || '').match(COORD_RE);
  if (!m) return null;
  const lat = Number(m[1]), lng = Number(m[2]);
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? [lat, lng] : null;
}

function decodeLabel(raw) {
  try { return decodeURIComponent(String(raw || '').replace(/\+/g, ' ')).trim(); } catch { return String(raw || '').trim(); }
}

function makePoint(name, lat, lng) {
  if (!inServiceArea({ lat, lng })) throw new Error('That Maps link is outside the Citi Bike area.');
  return { name: (name || 'Pinned place').trim() || 'Pinned place', lat: Number(lat.toFixed(5)), lng: Number(lng.toFixed(5)) };
}

// Fast client-side parser for full Google Maps & Apple Maps URLs that already carry coordinates.
// Returns null when server resolution is needed (short maps.app.goo.gl links or name-only URLs).
export function parseDirectMapLink(text) {
  const u = supportedUrl(text);
  if (!u || SHORT_PATHS.has(u.hostname)) return null;
  const host = u.hostname;

  if (APPLE_HOSTS.has(host)) {
    const saddr = u.searchParams.get('saddr') || u.searchParams.get('source');
    const daddr = u.searchParams.get('daddr') || u.searchParams.get('destination');
    if (saddr || daddr) {
      const sc = parseCoord(saddr);
      const dc = parseCoord(daddr);
      if ((!saddr || CURRENT_LOC.has(decodeLabel(saddr).toLowerCase()) || sc) && (!daddr || dc)) {
        return {
          kind: 'route',
          from: sc ? makePoint('Pinned place', sc[0], sc[1]) : null,
          to: dc ? makePoint('Pinned place', dc[0], dc[1]) : null,
        };
      }
      return null;
    }
    const values = ['name', 'q', 'query', 'address'].map((key) => u.searchParams.get(key));
    const ll = parseCoord(u.searchParams.get('coordinate')) || parseCoord(u.searchParams.get('ll'))
      || values.map(parseCoord).find(Boolean);
    const label = values.find((value) => value && !parseCoord(value));
    if (ll) return { kind: 'place', destination: makePoint(label || 'Pinned place', ll[0], ll[1]) };
    return null;
  }

  if (!GOOGLE_HOSTS.has(host)) return null;

  if (u.pathname === '/search') {
    const coords = parseCoord(u.searchParams.get('q'));
    return coords ? { kind: 'place', destination: makePoint('Pinned place', ...coords) } : null;
  }

  // Google Maps directions URL
  if (u.pathname.includes('/maps/dir') || u.searchParams.has('destination') || u.searchParams.has('daddr')) {
    const oq = u.searchParams.get('origin') || u.searchParams.get('saddr') || '';
    const dq = u.searchParams.get('destination') || u.searchParams.get('daddr') || '';
    if (oq || dq) {
      const oc = parseCoord(oq);
      const dc = parseCoord(dq);
      const oEmpty = !oq || CURRENT_LOC.has(decodeLabel(oq).toLowerCase());
      if ((oEmpty || oc) && dc) {
        return {
          kind: 'route',
          from: oc ? makePoint('Pinned place', oc[0], oc[1]) : null,
          to: makePoint('Pinned place', dc[0], dc[1]),
        };
      }
      return null;
    }
    if (u.pathname.includes('/maps/dir/')) {
      const after = u.pathname.split('/maps/dir/')[1];
      const stops = [];
      for (const seg of after.split('/')) {
        if (seg.startsWith('@') || seg.startsWith('data=')) break;
        stops.push(decodeLabel(seg));
      }
      while (stops.length > 1 && stops[stops.length - 1] === '') stops.pop();
      const waypoints = [...u.pathname.matchAll(WAYPOINT_1D2D_RE)].map((m) => [Number(m[2]), Number(m[1])]);
      if (stops.length >= 2) {
        const fromLabel = stops[0];
        const toLabel = stops[stops.length - 1];
        const fromEmpty = CURRENT_LOC.has(fromLabel.toLowerCase());
        const fromCoord = parseCoord(fromLabel) || (!fromEmpty && waypoints.length >= 2 ? waypoints[0] : null);
        const toCoord = parseCoord(toLabel) || (waypoints.length >= 1 ? waypoints[waypoints.length - 1] : null);
        if ((fromEmpty || fromCoord) && toCoord) {
          return {
            kind: 'route',
            from: fromEmpty ? null : makePoint(fromLabel, fromCoord[0], fromCoord[1]),
            to: makePoint(toLabel, toCoord[0], toCoord[1]),
          };
        }
      }
    }
    return null;
  }

  // Google Maps place/pin URL
  let name = '';
  const path = u.pathname.match(/^\/maps\/(place|search)\/([^/]*)/);
  if (path) {
    const seg = path[2];
    if (seg && !seg.startsWith('@')) name = decodeLabel(seg);
  }
  if (!name) name = u.searchParams.get('q') || u.searchParams.get('query') || u.searchParams.get('name');

  const pins = [...u.pathname.matchAll(PIN_3D4D_RE)];
  if (pins.length) {
    const last = pins[pins.length - 1];
    return { kind: 'place', destination: makePoint(name || 'Pinned place', Number(last[1]), Number(last[2])) };
  }
  for (const key of ['q', 'query', 'll', 'center']) {
    const val = u.searchParams.get(key);
    const c = parseCoord(val);
    if (c) return { kind: 'place', destination: makePoint(name && name !== val ? name : 'Pinned place', c[0], c[1]) };
  }
  if (/^\/maps\/search(?:\/|$)/.test(u.pathname)) {
    const coords = parseCoord(name);
    return coords ? { kind: 'place', destination: makePoint('Pinned place', ...coords) } : null;
  }
  const at = u.pathname.match(AT_RE);
  if (at) {
    return { kind: 'place', destination: makePoint(name || 'Pinned place', Number(at[1]), Number(at[2])) };
  }
  return null;
}

// Import any Google Maps or Apple Maps link: direct client parse when coords exist,
// otherwise expand/resolve via GET /bikes/resolve-map-link.
export async function importMapLink(text) {
  const direct = parseDirectMapLink(text);
  if (direct) return direct;
  const raw = supportedUrl(text)?.href;
  if (!raw) throw new Error('Paste a Google Maps or Apple Maps link, or an address.');
  return getJson('resolve-map-link', { url: raw });
}
