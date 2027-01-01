import seed from './exercise-library.json';
import { type Data, type WorkoutStorage, object } from './storage';

export const userId = 'personal-app';
export const tables = {
  library: 'workout_exercises',
  overrides: 'workout_exercise_overrides',
  activities: 'workout_activity_log',
  sessions: 'workout_sessions',
  active: 'workout_active_sessions',
  profile: 'workout_profiles',
};
export type Table = (typeof tables)[keyof typeof tables];
export const targets = {
  Chest: 6, Back: 6, Shoulders: 6, Arms: 9, Quads: 6, 'Hamstrings & glutes': 6, Calves: 3, Core: 3,
};
export const groups = Object.keys(targets);
export const str = (v: unknown, fallback = '') => typeof v === 'string' ? v : fallback;
export const num = (v: unknown, fallback = 0) => {
  if (typeof v !== 'number' && (typeof v !== 'string' || !v.trim())) return fallback;
  const number = Number(v);
  return Number.isFinite(number) ? number : fallback;
};
export const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter(x => typeof x === 'string') : [];
export const records = (v: unknown): Data[] => Array.isArray(v) ? v.map(object).filter(x => x !== undefined) : [];
export const datePart = (v: unknown) => str(v).split('T')[0];
export const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export function round(n: number, precision: number) {
  const scale = 10 ** precision;
  const midpoint = n * 2 ** (precision + 1);
  if (Number.isSafeInteger(midpoint) && Math.abs(midpoint % 2) === 1) {
    const lower = Math.floor(n * scale);
    return (lower + Math.abs(lower % 2)) / scale;
  }
  return Number(n.toFixed(precision));
}
export const timestamp = (v: unknown) => Date.parse(str(v));
export const nowISO = () => new Date().toISOString();
export const shortId = () => crypto.randomUUID().replaceAll('-', '').slice(0, 12);

export interface Exercise extends Data {
  id: string;
  name: string;
}

function isExercise(data: Data): data is Exercise {
  return typeof data.id === 'string' && data.id.length > 0 && typeof data.name === 'string';
}

interface Entry {
  key: string;
  value: Data;
}

function field(name: string) {
  if (!/^\w+$/.test(name)) throw new Error('Invalid SQLite JSON field');
  return `json_extract(payload, '$.${name}')`;
}

export class Repository {
  private libraryCache?: Exercise[];
  private overridesCache?: Map<string, Data>;

  constructor(readonly storage: WorkoutStorage) {}

  select(table: Table, filters: Record<string, string | null> = {}, suffix = '', bindings: (string | number)[] = []): Entry[] {
    const where = Object.entries(filters).map(([name, value]) => `${field(name)} ${value === null ? 'IS' : '='} ?`);
    return this.storage.query<{ row_key: string; payload: string }>(
      `SELECT row_key, payload FROM workout_rows WHERE table_name = ? ${where.map(clause => `AND ${clause}`).join(' ')} ${suffix || 'ORDER BY rowid'}`,
      table, ...Object.values(filters), ...bindings,
    ).flatMap(row => {
      const value = object(JSON.parse(row.payload));
      return value ? [{ key: row.row_key, value }] : [];
    });
  }

  write(table: Table, value: Data, existing?: Entry) {
    const key = existing?.key ?? crypto.randomUUID();
    const next = { id: key, created_at: nowISO(), ...existing?.value, ...value };
    this.storage.query(
      'INSERT INTO workout_rows VALUES (?, ?, ?) ON CONFLICT(table_name,row_key) DO UPDATE SET payload=excluded.payload',
      table, key, JSON.stringify(next),
    );
    return next;
  }

  remove(table: Table, entry: Entry) {
    this.storage.query('DELETE FROM workout_rows WHERE table_name = ? AND row_key = ?', table, entry.key);
  }

  library(): Exercise[] {
    if (this.libraryCache) return this.libraryCache;
    const rows = this.select(tables.library, {}, `ORDER BY ${field('sort_order')}, rowid`);
    const exercises = rows.map(row => object(row.value.payload)).filter(row => row !== undefined).filter(isExercise);
    return this.libraryCache = exercises.length ? exercises : seed;
  }

  createExercise(name: string, fields: Data): Exercise {
    const library = this.library();
    const existing = new Set(library.map(ex => ex.id));
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'custom-exercise';
    let id = base;
    for (let suffix = 2; existing.has(id); suffix++) id = `${base}-${suffix}`;
    const exercise = { ...fields, id, name };
    this.storage.transaction(() => {
      if (!this.select(tables.library, {}, 'ORDER BY rowid LIMIT 1').length) {
        for (const [sort_order, payload] of seed.entries()) {
          this.write(tables.library, { id: payload.id, sort_order, payload });
        }
      }
      this.write(tables.library, { id, sort_order: library.length, payload: exercise });
    });
    this.libraryCache = undefined;
    return exercise;
  }

  overrides() {
    return this.overridesCache ??= new Map(this.select(tables.overrides, { user_id: userId })
      .map(({ value }) => [str(value.exercise_id), Object.fromEntries(Object.entries(value).filter(([, v]) => v != null))]));
  }

  updateOverride(id: string, fields: Data) {
    const identity = { exercise_id: id, user_id: userId };
    this.write(tables.overrides, { ...identity, ...fields }, this.select(tables.overrides, identity)[0]);
    this.overridesCache = undefined;
  }

  profile() {
    const raw = object(this.select(tables.profile, { user_id: userId })[0]?.value.profile);
    const weekly = object(raw?.weekly_set_targets);
    return {
      disabled_exercise_ids: [...new Set(strings(raw?.disabled_exercise_ids).filter(Boolean))],
      working_time_per_set_seconds: Math.trunc(num(raw?.working_time_per_set_seconds)) > 0
        ? Math.trunc(num(raw?.working_time_per_set_seconds)) : 90,
      weekly_set_targets: Object.fromEntries(Object.entries(targets).map(([group, fallback]) => {
        const target = Math.trunc(num(weekly?.[group]));
        return [group, target > 0 ? target : fallback];
      })),
    };
  }

  saveProfile(profile: Data) {
    const identity = { user_id: userId };
    this.write(tables.profile, { ...identity, profile }, this.select(tables.profile, identity)[0]);
    return this.profile();
  }

  activities(start?: string, end?: string, type?: string, limit?: number) {
    const filters: Record<string, string> = type ? { user_id: userId, activity_type: type } : { user_id: userId };
    const date = field('activity_date');
    return this.select(tables.activities, filters, `${start && end ? `AND ${date} BETWEEN ? AND ?` : ''}
      ORDER BY ${date} DESC, ${field('created_at')} DESC, rowid ${limit === undefined ? '' : 'LIMIT ?'}`,
    [...(start && end ? [start, end] : []), ...(limit === undefined ? [] : [limit])]).map(row => row.value);
  }

  sessions(start?: string, end?: string) {
    const date = field('session_date');
    const range = start && end;
    return this.select(tables.sessions, { user_id: userId },
      `${range ? `AND ${date} BETWEEN ? AND ?` : ''} ORDER BY ${field('created_at')} ASC, rowid`,
      range ? [start, end] : []).map(row => row.value);
  }

  active() {
    const active = this.select(tables.active, { user_id: userId, deleted_at: null },
      `ORDER BY ${field('updated_at')} DESC, rowid LIMIT 1`)[0]?.value;
    if (!active || this.session(str(active.session_id))) return null;
    return { session_id: active.session_id, session: active.session_payload ?? {}, progress: active.progress_payload ?? {}, updated_at: active.updated_at ?? null };
  }

  session(id: string) {
    return this.select(tables.sessions, { user_id: userId, session_id: id }, 'ORDER BY rowid LIMIT 1')[0];
  }

  sessionsByIds(ids: ReadonlySet<string>) {
    const sessions = new Map<string, Data>();
    if (!ids.size) return sessions;
    const rows = this.select(tables.sessions, { user_id: userId, deleted_at: null },
      `AND ${field('session_id')} IN (SELECT value FROM json_each(?)) ORDER BY rowid`, [JSON.stringify([...ids])]);
    for (const { value } of rows) {
      const id = str(value.session_id);
      if (!sessions.has(id)) sessions.set(id, value);
    }
    return sessions;
  }

  clearActive(id?: string) {
    const filters: Record<string, string | null> = { user_id: userId, deleted_at: null };
    if (id) filters.session_id = id;
    for (const entry of this.select(tables.active, filters)) this.write(tables.active, { deleted_at: nowISO() }, entry);
  }
}
