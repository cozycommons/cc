import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

type Json = Record<string, unknown>;
export interface Room { id: string; name: string; x: number; y: number; w: number; h: number }
export interface Layout { rooms: Room[] }
export type Pins = Record<string, { x_pct: number; y_pct: number }>;
export interface Snapshot {
  source_mode: string;
  captured_at: string;
  summary: Json;
  devices: Json[];
  history: unknown[];
  events: unknown[];
  received_at: string;
}

/** The MCP tools show agents their own wording for each code, never this app's message. */
export type ErrorCode =
  | 'invalid_request' | 'too_large' | 'rate_limited' | 'data_conflict'
  | 'device_count' | 'device_ids' | 'duplicate_ids' | 'invalid_state' | 'invalid_brightness' | 'invalid_key'
  | 'setup_required' | 'home_offline' | 'unknown_device' | 'ambiguous_device' | 'read_only' | 'off_only'
  | 'key_conflict' | 'key_expired' | 'too_many_pending' | 'already_claimed' | 'already_finished';

export class HomeError extends Error {
  constructor(
    message: string, readonly status: 409 | 413 | 422 | 429 = 422,
    readonly code: ErrorCode = 'invalid_request', readonly retryAfter?: number,
  ) {
    super(message);
  }
}

const maxDevices = 120;
const maxPins = 1000;
export const defaultLayout: Layout = {
  rooms: [
    { id: 'living_room', name: 'Living / Office', x: 0, y: 0, w: 60, h: 56 },
    { id: 'kitchen', name: 'Kitchen', x: 0, y: 56, w: 35, h: 44 },
    { id: 'entry', name: 'Entry', x: 35, y: 56, w: 25, h: 44 },
    { id: 'bathroom', name: 'Bathroom', x: 60, y: 56, w: 40, h: 44 },
    { id: 'bedroom', name: 'Bedroom', x: 60, y: 0, w: 40, h: 56 },
  ],
};

export function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Cuts by code point, so an emoji is never split. */
const clip = (value: string, length: number) => Array.from(value).slice(0, length).join('');
const text = (value: unknown, fallback: string, length: number) => clip(
  (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') && value ? String(value) : fallback, length);
const round = (value: number, digits: number) => Number(value.toFixed(digits));
const percent = (value: number) => Math.max(0, Math.min(100, value));

/** UTC with six decimals, so stored times keep Postgres precision and compare as text. */
export function timestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const match = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.(\d{1,9}))?(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(value);
  if (!match) return null;
  const [, fraction = '', zone = 'Z'] = match;
  const offset = /^z$/i.test(zone) ? 'Z' : zone.length === 3 ? `${zone}:00` : zone.replace(/^(...)(\d\d)$/, '$1:$2');
  const time = new Date(`${value.slice(0, 10)}T${value.slice(11, 19)}${offset}`);
  if (Number.isNaN(time.getTime())) return null;
  const iso = time.toISOString();
  return iso.length === 24 ? `${iso.slice(0, 19)}.${fraction.slice(0, 6).padEnd(6, '0')}Z` : null;
}

export const at = (ms: number) => new Date(ms).toISOString().replace('Z', '000Z');

const tokenFormat = /^cch_[A-Za-z0-9_-]{16,124}$/;
export const isBridgeToken = (token: string | null): token is string => token !== null && tokenFormat.test(token);
export const mintToken = () => `cch_${randomBytes(32).toString('base64url')}`;
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export function sameHash(left: string, right: string) {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function hasMigrationToken(request: Request, token?: string) {
  return Boolean(token) && sameHash(
    hashToken(request.headers.get('Authorization') ?? ''), hashToken(`Bearer ${token}`));
}

export function normalizeLayout(raw: unknown): Layout {
  const rooms = isObject(raw) ? raw.rooms : null;
  if (!Array.isArray(rooms) || rooms.length < 1 || rooms.length > 20) throw new HomeError('Invalid apartment room layout.');
  const seen = new Set<string>();
  return {
    rooms: rooms.map((room: unknown) => {
      if (!isObject(room)) throw new HomeError('Invalid apartment room layout.');
      const id = clip(text(room.id, '', Infinity).trim(), 48);
      const name = clip(text(room.name, '', Infinity).trim(), 60);
      const [x, y, w, h] = [room.x, room.y, room.w, room.h].map((value) =>
        typeof value === 'number' ? round(value, 2) : NaN);
      if (!id || !name || seen.has(id) ||
          !(x >= 0 && x < 100 && y >= 0 && y < 100 && w >= 4 && w <= 100 && h >= 4 && h <= 100)) {
        throw new HomeError('Invalid apartment room layout.');
      }
      seen.add(id);
      return { id, name, x, y, w, h };
    }),
  };
}

export function normalizePins(raw: unknown): Pins {
  if (!isObject(raw) || Object.keys(raw).length > maxDevices) throw new HomeError('Invalid device pin coordinates.');
  return Object.fromEntries(Object.entries(raw).map(([entity, pin]) => {
    if (!entity.trim() || entity.length > 120 || !isObject(pin) ||
        typeof pin.x_pct !== 'number' || typeof pin.y_pct !== 'number') {
      throw new HomeError('Invalid device pin coordinates.');
    }
    return [entity.trim(), { x_pct: round(percent(pin.x_pct), 2), y_pct: round(percent(pin.y_pct), 2) }];
  }));
}

export function mergePins(current: Pins, changes: Pins): Pins {
  const merged = Object.fromEntries([...Object.entries(current), ...Object.entries(changes)]);
  if (Object.keys(merged).length > maxPins) throw new HomeError('Too many saved device pins.');
  return merged;
}

const profileUpdate = z.strictObject({
  name: z.string().trim().min(1).max(80).nullish(),
  layout: z.record(z.string(), z.unknown()).nullish(),
  device_pins: z.record(z.string(), z.unknown()).nullish(),
});

export function parseProfileUpdate(raw: unknown) {
  const parsed = profileUpdate.safeParse(raw);
  if (!parsed.success) throw new HomeError('Invalid home profile.');
  const { name, layout, device_pins: pins } = parsed.data;
  return {
    name: name ?? undefined,
    layout: layout ? normalizeLayout(layout) : undefined,
    pins: pins ? normalizePins(pins) : undefined,
  };
}

export function applyPins(snapshot: Snapshot | null, pins: Pins): Snapshot | null {
  if (!snapshot) return null;
  return {
    ...snapshot,
    devices: snapshot.devices.map((device) => {
      const entity = device.entity_id;
      return typeof entity === 'string' && Object.hasOwn(pins, entity) ? { ...device, ...pins[entity] } : device;
    }),
  };
}

const privateAddress = /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/;
const maxDepth = 32;
function hasPrivateAddress(value: unknown, depth = 0): boolean {
  // SQLite refuses JSON nested deeper than 1,000 levels, and recursion has its own limit.
  if (depth > maxDepth) throw new HomeError('Home telemetry is nested too deeply.');
  if (typeof value === 'string') return privateAddress.test(value);
  if (Array.isArray(value)) return value.some((item) => hasPrivateAddress(item, depth + 1));
  return isObject(value) && Object.entries(value).some(([key, item]) =>
    privateAddress.test(key) || hasPrivateAddress(item, depth + 1));
}

export function parseSnapshot(raw: unknown, now: number): Omit<Snapshot, 'received_at'> {
  const invalid = () => new HomeError('Invalid home telemetry payload.');
  if (!isObject(raw)) throw invalid();
  const mode = raw.source_mode || 'simulated';
  const captured = raw.captured_at ? timestamp(raw.captured_at) : at(now);
  const { summary, devices, history = [], events = [] } = raw;
  if ((mode !== 'simulated' && mode !== 'hybrid' && mode !== 'live') || !captured || !isObject(summary) ||
      !Array.isArray(devices) || devices.length > maxDevices ||
      !Array.isArray(history) || history.length > 240 || !Array.isArray(events) || events.length > 100) throw invalid();
  if (hasPrivateAddress(raw)) throw invalid();
  return {
    source_mode: mode,
    captured_at: captured,
    summary,
    devices: devices.map((item: unknown) => {
      if (!isObject(item) || typeof item.entity_id !== 'string') throw invalid();
      const { x_pct: x = 50, y_pct: y = 50 } = item;
      if (typeof x !== 'number' || typeof y !== 'number') throw invalid();
      return {
        entity_id: clip(item.entity_id, 120),
        name: text(item.name, item.entity_id, 80),
        room: text(item.room, 'living_room', 40),
        category: text(item.category, 'sensor', 32),
        state: text(item.state, 'unknown', 40),
        hardware_status: item.hardware_status === 'live' ? 'live' : 'simulated',
        x_pct: percent(x),
        y_pct: percent(y),
        attributes: isObject(item.attributes) ? item.attributes : {},
      };
    }),
    history,
    events,
  };
}

interface RoomSummary {
  count: number; live_count: number; lights_on: number; active_leaks: number; temp_f?: number; co2_ppm?: number;
}

export function roomSummary(snapshot: Snapshot | null) {
  const rooms = new Map<string, RoomSummary>();
  for (const device of snapshot?.devices ?? []) {
    const name = text(device.room, 'living_room', Infinity);
    const room = rooms.get(name) ?? { count: 0, live_count: 0, lights_on: 0, active_leaks: 0 };
    rooms.set(name, room);
    const { category, state } = device;
    const attributes = isObject(device.attributes) ? device.attributes : {};
    const reading = (...keys: string[]) => keys.map((key) => attributes[key]).find((value) => typeof value === 'number');
    room.count += 1;
    if (device.hardware_status === 'live') room.live_count += 1;
    if ((category === 'light' || category === 'plug') && state === 'on') room.lights_on += 1;
    else if (category === 'leak' && state === 'wet') room.active_leaks += 1;
    else if (category === 'climate') {
      const value = reading('temp_f', 'current_temp_f', 'current_temperature', 'temperature');
      if (value !== undefined) room.temp_f ??= round(value, 1);
    } else if (category === 'air_quality') {
      const value = reading('co2_ppm', 'co2');
      if (value !== undefined) room.co2_ppm ??= round(value, 1);
    }
  }
  return Object.fromEntries(rooms);
}

export function stateEtag(parts: unknown[]) {
  return `W/"${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)}"`;
}

export function etagMatches(header: string | null, etag: string) {
  const strong = (value: string) => value.trim().replace(/^W\//, '');
  return (header ?? '').split(',').some((value) => value.trim() === '*' || strong(value) === strong(etag));
}

/** In-memory sliding window. A restart clears it, as it did on the shared API. */
export class RateLimiter {
  #hits = new Map<string, number[]>();

  take(key: string, limit: number, now: number, window = 60_000): number | null {
    if (this.#hits.size > 1000) {
      for (const [stale, times] of this.#hits) if ((times.at(-1) ?? 0) <= now - window) this.#hits.delete(stale);
    }
    const recent = (this.#hits.get(key) ?? []).filter((time) => time > now - window);
    this.#hits.set(key, recent);
    if (recent.length >= limit) return Math.max(1, Math.ceil((recent[0] + window - now) / 1000));
    recent.push(now);
    return null;
  }
}
