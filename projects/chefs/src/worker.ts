import type { UserId } from '@cozy/app';
import { singleton, userId, userObject } from '@cozy/app/http';
import { sqliteObject } from '@cozy/app/worker';
import { z } from 'zod';
import { roastForecast } from './roast.ts';

interface Env {
  ASSETS: Fetcher;
  CHEFS: DurableObjectNamespace<ChefsDO>;
}

const cooks = '/api/chefs/cooks';
const noStore = { 'Cache-Control': 'private, no-store' };
const failure = (detail: string, status: number) => Response.json({ detail }, { status, headers: noStore });
const equipment = z.string().regex(/^[a-z][a-z0-9_:-]{0,63}$/);
const cook = z.strictObject({
  id: z.uuid(),
  technique: z.literal('roast'),
  equipment,
  started_at: z.iso.datetime({ offset: true }),
  setup: z.record(z.string(), z.unknown()),
  readings: z.array(z.tuple([z.number().min(0).max(1440), z.number().min(-20).max(300)])).max(1440),
});

async function readBody(request: Request, kind: 'forecast' | 'cook' = 'cook') {
  const reader = request.body?.getReader();
  if (!reader) return { error: failure(`Missing ${kind}.`, 422) };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 100_000) {
        await reader.cancel();
        return { error: failure(`${kind === 'forecast' ? 'Forecast' : 'Cook'} is too large.`, 413) };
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

  #migrateUser(user: UserId): Promise<void> | undefined {
    if (this.db.query('SELECT 1 FROM migrated_users WHERE user_id = ?', user).toArray().length) return;
    const pending = this.#migrations.get(user);
    if (pending) return pending;
    const migration = this.#copyLegacyCooks(user).finally(() => this.#migrations.delete(user));
    this.#migrations.set(user, migration);
    return migration;
  }

  async #copyLegacyCooks(user: UserId) {
    const legacy = userObject(this.env.CHEFS, user);
    const rows: CookRow[] = [];
    let after = '';
    for (;;) {
      const page = await legacy.readLegacyCooks(user, after);
      rows.push(...page);
      const last = page.at(-1);
      if (!last || page.length < migrationPageSize) break;
      after = last.id;
    }
    this.db.transaction(() => {
      for (const row of rows) {
        this.db.query('INSERT OR IGNORE INTO cooks (user_id, id, equipment, started_at, cook) VALUES (?, ?, ?, ?, ?)',
          user, row.id, row.equipment, row.started_at, row.cook);
      }
      this.db.query('INSERT INTO migrated_users (user_id, migrated_at) VALUES (?, ?)', user, new Date().toISOString());
    });
  }

  async fetch(request: Request) {
    const user = userId(request.headers.get('X-Commons-App-User'));
    if (!user) return failure('Sign in to keep your cooks.', 401);
    if (!this.ctx.id.equals(this.env.CHEFS.idFromName('singleton'))) return failure('Not found.', 404);
    const url = new URL(request.url);
    const key = url.pathname.startsWith(cooks + '/') ? userId(url.pathname.slice(cooks.length + 1)) : null;
    if (url.pathname !== cooks && !key) return failure('Not found.', 404);
    try {
      const migration = this.#migrateUser(user);
      if (migration) await migration;
    } catch {
      return failure('Could not load saved cooks. Try again.', 503);
    }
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
        this.db.query('DELETE FROM cooks WHERE user_id = ? AND equipment = ?', user, name.data);
        return new Response(null, { status: 204, headers: noStore });
      }
      return failure('Method not allowed.', 405);
    }
    if (request.method !== 'PUT') return failure('Method not allowed.', 405);
    const body = await readBody(request);
    if (body.error) return body.error;
    const parsed = cook.safeParse(body.payload);
    if (!parsed.success || new TextEncoder().encode(JSON.stringify(parsed.data.setup)).length > 4000) {
      return failure('Invalid cook.', 422);
    }
    const saved = parsed.data;
    if (key !== saved.id.toLowerCase()) return failure('The cook id in the path and the body differ.', 422);
    const started = new Date(saved.started_at);
    if (!Number.isFinite(started.getTime())) return failure('Invalid start time.', 422);
    return this.db.transaction(() => {
      if (this.db.query('SELECT 1 FROM cooks WHERE user_id = ? AND id = ?', user, key).toArray().length) {
        return new Response(null, { status: 204, headers: noStore });
      }
      if (this.db.query<{ count: number }>('SELECT count(*) AS count FROM cooks WHERE user_id = ?', user).one().count >= 1000) {
        return failure('You have 1000 saved cooks. Forget an oven to make room.', 409);
      }
      this.db.query('INSERT INTO cooks (user_id, id, equipment, started_at, cook) VALUES (?, ?, ?, ?, ?)',
        user, key, saved.equipment, started.toISOString(),
        JSON.stringify({ ...saved, id: key, started_at: started.toISOString() }));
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
      const body = await readBody(request, 'forecast');
      if (body.error) return body.error;
      try {
        return Response.json(roastForecast(body.payload), { headers: noStore });
      } catch {
        return failure('Invalid forecast.', 422);
      }
    }
    if (path.startsWith('/_admin/')) return failure('Not found.', 404);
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
