import { createHash, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { UserId } from '@cozy/app';
import { singleton, userId, userObject } from '@cozy/app/http';
import { sqliteObject } from '@cozy/app/worker';
import { z } from 'zod';
import { roastForecast } from './roast.ts';

interface Env {
  ASSETS: Fetcher;
  CHEFS: DurableObjectNamespace<ChefsDO>;
  MIGRATION_TOKEN?: string;
}

const cooks = '/api/chefs/cooks';
const adminMethods: Record<string, string> = { '/_admin/export': 'GET', '/_admin/import': 'POST' };
const maxCooks = 1000;
// Small enough for one import to fit the 10 ms of CPU that Workers Free allows a request.
const maxImportBatch = 50;
const noStore = { 'Cache-Control': 'private, no-store' };
const failure = (detail: string, status: number) => Response.json({ detail }, { status, headers: noStore });
const equipment = z.string().regex(/^[a-z][a-z0-9_:-]{0,63}$/);
const encoder = new TextEncoder();

/** One plain loop: a schema per reading costs too much CPU for a batch of long cooks. */
function isReadings(value: unknown): value is [number, number][] {
  if (!Array.isArray(value) || value.length > 1440) return false;
  for (const reading of value) {
    if (!Array.isArray(reading) || reading.length !== 2) return false;
    const [minute, celsius] = reading;
    if (!Number.isFinite(minute) || minute < 0 || minute > 1440) return false;
    if (!Number.isFinite(celsius) || celsius < -20 || celsius > 300) return false;
  }
  return true;
}

const cook = z.strictObject({
  id: z.uuid(),
  technique: z.literal('roast'),
  equipment,
  started_at: z.iso.datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value))),
  setup: z.record(z.string(), z.unknown())
    .refine((setup) => encoder.encode(JSON.stringify(setup)).length <= 4000),
  readings: z.custom<[number, number][]>(isReadings),
});

const cookImport = z.strictObject({ cooks: z.array(cook).max(maxImportBatch) });
const bodyLimits = { Forecast: 100_000, Cook: 100_000, Import: 256 * 1024 };

const digest = (value: string) => createHash('sha256').update(value).digest();

/** The user an operator is migrating, or the refusal to send. */
function migrationUser(request: Request, token?: string): UserId | Response {
  const supplied = request.headers.get('Authorization') ?? '';
  if (!token || !timingSafeEqual(digest(supplied), digest(`Bearer ${token}`))) return failure('Not found.', 404);
  return userId(request.headers.get('X-Migration-User')) ?? failure('Valid X-Migration-User required.', 400);
}

async function readBody(request: Request, name: keyof typeof bodyLimits = 'Cook') {
  const kind = name.toLowerCase();
  const reader = request.body?.getReader();
  if (!reader) return { error: failure(`Missing ${kind}.`, 422) };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > bodyLimits[name]) {
        await reader.cancel();
        return { error: failure(`${name} is too large.`, 413) };
      }
      text += decoder.decode(value, { stream: true });
    }
    const payload: unknown = JSON.parse(text + decoder.decode());
    return { payload };
  } catch {
    return { error: failure(`Invalid ${kind}.`, 422) };
  }
}

type CookRow = { id: string; equipment: string; started_at: string; cook: string };
const migrationPageSize = 100;

function cookRow(saved: z.infer<typeof cook>): CookRow {
  const id = saved.id.toLowerCase();
  const started_at = new Date(saved.started_at).toISOString();
  return { id, equipment: saved.equipment, started_at, cook: JSON.stringify({ ...saved, id, started_at }) };
}

/** Compares what the JSON says: Postgres and a browser order the keys of a setup differently. */
const sameCook = (a: string, b: string) => a === b || isDeepStrictEqual(JSON.parse(a), JSON.parse(b));

class TooManyCooks extends Error {}

export class ChefsDO extends sqliteObject<Env>({ schema: `
  CREATE TABLE cooks (id TEXT PRIMARY KEY, equipment TEXT NOT NULL, started_at TEXT NOT NULL, cook TEXT NOT NULL);
  CREATE INDEX cooks_latest ON cooks (equipment, started_at DESC, id DESC);
`, migrations: [`
  ALTER TABLE cooks RENAME TO legacy_cooks;
  DROP INDEX cooks_latest;
  CREATE TABLE cooks (
    user_id TEXT NOT NULL, id TEXT NOT NULL, equipment TEXT NOT NULL, started_at TEXT NOT NULL, cook TEXT NOT NULL,
    PRIMARY KEY (user_id, id)
  );
  CREATE INDEX cooks_latest ON cooks (user_id, equipment, started_at DESC, id DESC);
  CREATE TABLE migrated_users (user_id TEXT PRIMARY KEY, migrated_at TEXT NOT NULL);
`, `
  CREATE TABLE forgotten (
    user_id TEXT NOT NULL, equipment TEXT NOT NULL, forgotten_at TEXT NOT NULL,
    PRIMARY KEY (user_id, equipment)
  );
`] }) {
  #migrations = new Map<UserId, Promise<void>>();

  readLegacyCooks(user: UserId, after: string): CookRow[] {
    if (!this.ctx.id.equals(this.env.CHEFS.idFromName(`user:${user}`))) {
      throw new Error('Not the legacy object for this user.');
    }
    return this.db.query<CookRow>(
      'SELECT id, equipment, started_at, cook FROM legacy_cooks WHERE id > ? ORDER BY id LIMIT ?',
      after, migrationPageSize,
    ).toArray();
  }

  #isMigrated(user: UserId) {
    return this.db.query('SELECT 1 FROM migrated_users WHERE user_id = ?', user).toArray().length > 0;
  }

  #migrateUser(user: UserId): Promise<void> | undefined {
    if (this.#isMigrated(user)) return;
    const pending = this.#migrations.get(user);
    if (pending) return pending;
    const migration = this.#copyLegacyCooks(user).finally(() => this.#migrations.delete(user));
    this.#migrations.set(user, migration);
    return migration;
  }

  async #legacyCooks(user: UserId) {
    const legacy = userObject(this.env.CHEFS, user);
    const rows: CookRow[] = [];
    let after = '';
    for (;;) {
      const page = await legacy.readLegacyCooks(user, after);
      rows.push(...page);
      const last = page.at(-1);
      if (!last || page.length < migrationPageSize) return rows;
      after = last.id;
    }
  }

  async #copyLegacyCooks(user: UserId) {
    const rows = await this.#legacyCooks(user);
    this.db.transaction(() => {
      for (const row of rows) this.#insertCook(user, row);
      this.db.query('INSERT INTO migrated_users (user_id, migrated_at) VALUES (?, ?)', user, new Date().toISOString());
    });
  }

  #countCooks(user: UserId) {
    return this.db.query<{ count: number }>('SELECT count(*) AS count FROM cooks WHERE user_id = ?', user).one().count;
  }

  #insertCook(user: UserId, row: CookRow) {
    this.db.query('INSERT OR IGNORE INTO cooks (user_id, id, equipment, started_at, cook) VALUES (?, ?, ?, ?, ?)',
      user, row.id, row.equipment, row.started_at, row.cook);
  }

  #hasCook(user: UserId, id: string) {
    return this.db.query('SELECT 1 FROM cooks WHERE user_id = ? AND id = ?', user, id).toArray().length > 0;
  }

  /** Whether an old copy of this cook must stay out, because its oven was forgotten after it started. */
  #isForgotten(user: UserId, row: CookRow) {
    const [forgotten] = this.db.query<{ forgotten_at: string }>(
      'SELECT forgotten_at FROM forgotten WHERE user_id = ? AND equipment = ?', user, row.equipment,
    ).toArray();
    return forgotten !== undefined && Date.parse(row.started_at) <= Date.parse(forgotten.forgotten_at);
  }

  #forgetCooks(user: UserId, name: string) {
    this.db.transaction(() => {
      this.db.query(`INSERT INTO forgotten (user_id, equipment, forgotten_at) VALUES (?, ?, ?)
        ON CONFLICT (user_id, equipment) DO UPDATE SET forgotten_at = excluded.forgotten_at`,
      user, name, new Date().toISOString());
      this.db.query('DELETE FROM cooks WHERE user_id = ? AND equipment = ?', user, name);
    });
  }

  #storedCooks(user: UserId) {
    return this.db.query<{ id: string; cook: string }>('SELECT id, cook FROM cooks WHERE user_id = ? ORDER BY id', user).toArray();
  }

  /** What an export would hold after the per-user copy, without making that copy. */
  async #previewCooks(user: UserId) {
    if (this.#isMigrated(user)) return this.#storedCooks(user);
    const legacy = await this.#legacyCooks(user);
    const stored = this.#storedCooks(user);
    if (this.#isMigrated(user)) return stored; // another request made the copy meanwhile
    const rows = new Map([...legacy, ...stored].map((row) => [row.id, row]));
    return [...rows.values()].sort((a, b) => a.id < b.id ? -1 : 1);
  }

  /** Every stored cook is already canonical JSON, so it is sent as it is. */
  #exportCooks(user: UserId, rows: { cook: string }[]) {
    return new Response(
      `{"version":1,"user_id":${JSON.stringify(user)},"cooks":[${rows.map((row) => row.cook).join(',')}]}`,
      { headers: { ...noStore, 'Content-Type': 'application/json' } },
    );
  }

  async #importCooks(request: Request, user: UserId) {
    const body = await readBody(request, 'Import');
    if (body.error) return body.error;
    const parsed = cookImport.safeParse(body.payload);
    if (!parsed.success) return failure('Invalid import.', 422);
    const incoming = parsed.data.cooks;
    try {
      return this.db.transaction(() => {
        let imported = 0, skipped = 0;
        const forgotten_ids: string[] = [], conflicts: string[] = [];
        for (const saved of incoming) {
          const row = cookRow(saved);
          const [stored] = this.db.query<{ cook: string }>(
            'SELECT cook FROM cooks WHERE user_id = ? AND id = ?', user, row.id,
          ).toArray();
          if (stored) {
            skipped += 1;
            if (!sameCook(stored.cook, row.cook)) conflicts.push(row.id);
          } else if (this.#isForgotten(user, row)) {
            forgotten_ids.push(row.id);
          } else {
            this.#insertCook(user, row);
            imported += 1;
          }
        }
        const total = this.#countCooks(user);
        if (total > maxCooks) throw new TooManyCooks();
        return Response.json(
          { imported, skipped, forgotten: forgotten_ids.length, forgotten_ids, conflicts, total }, { headers: noStore },
        );
      });
    } catch (error) {
      if (error instanceof TooManyCooks) return failure(`This import would exceed ${maxCooks} saved cooks.`, 409);
      throw error;
    }
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    const admin = url.pathname.startsWith('/_admin/');
    const user = admin ? migrationUser(request, this.env.MIGRATION_TOKEN) : userId(request.headers.get('X-Commons-App-User'));
    if (user instanceof Response) return user;
    if (!user) return failure('Sign in to keep your cooks.', 401);
    if (!this.ctx.id.equals(this.env.CHEFS.idFromName('singleton'))) return failure('Not found.', 404);
    const adminMethod = adminMethods[url.pathname];
    if (adminMethod && request.method !== adminMethod) return failure('Method not allowed.', 405);
    const key = url.pathname.startsWith(cooks + '/') ? userId(url.pathname.slice(cooks.length + 1)) : null;
    if (url.pathname !== cooks && !key && !adminMethod) return failure('Not found.', 404);
    try {
      if (adminMethod === 'GET' && url.searchParams.get('readonly') === '1') {
        return this.#exportCooks(user, await this.#previewCooks(user));
      }
      const migration = this.#migrateUser(user);
      if (migration) await migration;
    } catch {
      return failure('Could not load saved cooks. Try again.', 503);
    }
    if (adminMethod) return adminMethod === 'GET' ? this.#exportCooks(user, this.#storedCooks(user)) : this.#importCooks(request, user);
    if (url.pathname === cooks) {
      const name = equipment.safeParse(url.searchParams.get('equipment'));
      if (!name.success) return failure('Invalid equipment.', 422);
      if (request.method === 'GET') {
        const rows = this.db.query<{ cook: string }>(
          'SELECT cook FROM cooks WHERE user_id = ? AND equipment = ? ORDER BY started_at DESC, id DESC LIMIT 10',
          user, name.data,
        ).toArray();
        return Response.json(rows.map((row) => JSON.parse(row.cook)), { headers: noStore });
      }
      if (request.method === 'DELETE') {
        this.#forgetCooks(user, name.data);
        return new Response(null, { status: 204, headers: noStore });
      }
      return failure('Method not allowed.', 405);
    }
    if (request.method !== 'PUT') return failure('Method not allowed.', 405);
    const body = await readBody(request);
    if (body.error) return body.error;
    const parsed = cook.safeParse(body.payload);
    if (!parsed.success) return failure('Invalid cook.', 422);
    const row = cookRow(parsed.data);
    if (key !== row.id) return failure('The cook id in the path and the body differ.', 422);
    return this.db.transaction(() => {
      if (this.#hasCook(user, key)) return new Response(null, { status: 204, headers: noStore });
      if (url.searchParams.get('source') === 'legacy' && this.#isForgotten(user, row)) {
        return Response.json({ forgotten: true }, { headers: noStore });
      }
      if (this.#countCooks(user) >= maxCooks) {
        return failure(`You have ${maxCooks} saved cooks. Forget an oven to make room.`, 409);
      }
      this.#insertCook(user, row);
      return new Response(null, { status: 204, headers: noStore });
    });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/health') return Response.json({ ok: true, app: 'chefs' }, { headers: noStore });
    if (path === '/api/chefs/roast/forecast') {
      if (request.method !== 'POST') return failure('Method not allowed.', 405);
      const body = await readBody(request, 'Forecast');
      if (body.error) return body.error;
      try {
        return Response.json(roastForecast(body.payload), { headers: noStore });
      } catch {
        return failure('Invalid forecast.', 422);
      }
    }
    if (path.startsWith('/_admin/')) {
      const target = migrationUser(request, env.MIGRATION_TOKEN);
      return target instanceof Response ? target : singleton(env.CHEFS).fetch(request);
    }
    const user = userId(request.headers.get('X-Commons-App-User'));
    const role = request.headers.get('X-Commons-App-Role');
    const verified = user && (role === 'owner' || role === 'contributor' || role === 'member') ? user : null;
    if (path === '/api/chefs/health') return Response.json({ user: verified, role: verified ? role : 'public' }, { headers: noStore });
    if (path === cooks || (path.startsWith(cooks + '/') && userId(path.slice(cooks.length + 1)))) {
      if (!verified) return failure('Sign in to keep your cooks.', 401);
      const expected = request.headers.get('X-Chefs-Account');
      if (expected !== null && expected !== verified) return failure('Your account changed. Reload Cozy Chefs.', 409);
      return singleton(env.CHEFS).fetch(request);
    }
    if (path.startsWith('/api/')) return failure('Not found.', 404);
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
