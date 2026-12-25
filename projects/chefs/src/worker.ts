import { userId, userObject } from '@cozy/app/http';
import { sqliteObject } from '@cozy/app/worker';
import { z } from 'zod';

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

async function readCook(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return { error: failure('Missing cook.', 422) };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 100_000) {
        await reader.cancel();
        return { error: failure('Cook is too large.', 413) };
      }
      text += decoder.decode(value, { stream: true });
    }
    const parsed = cook.safeParse(JSON.parse(text + decoder.decode()));
    if (parsed.success && new TextEncoder().encode(JSON.stringify(parsed.data.setup)).length <= 4000) return { cook: parsed.data };
  } catch {
    return { error: failure('Invalid cook.', 422) };
  }
  return { error: failure('Invalid cook.', 422) };
}

export class ChefsDO extends sqliteObject<Env>({ schema: `
  CREATE TABLE cooks (id TEXT PRIMARY KEY, equipment TEXT NOT NULL, started_at TEXT NOT NULL, cook TEXT NOT NULL);
  CREATE INDEX cooks_latest ON cooks (equipment, started_at DESC, id DESC);
` }) {
  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === cooks) {
      const name = equipment.safeParse(url.searchParams.get('equipment'));
      if (!name.success) return failure('Invalid equipment.', 422);
      if (request.method === 'GET') {
        const rows = this.db.query<{ cook: string }>(
          'SELECT cook FROM cooks WHERE equipment = ? ORDER BY started_at DESC, id DESC LIMIT 10', name.data,
        ).toArray();
        return Response.json(rows.map((row) => JSON.parse(row.cook)), { headers: noStore });
      }
      if (request.method === 'DELETE') {
        this.db.query('DELETE FROM cooks WHERE equipment = ?', name.data);
        return new Response(null, { status: 204, headers: noStore });
      }
      return failure('Method not allowed.', 405);
    }
    if (request.method !== 'PUT') return failure('Method not allowed.', 405);
    const key = url.pathname.slice(cooks.length + 1).toLowerCase();
    const parsed = await readCook(request);
    if (parsed.error) return parsed.error;
    const saved = parsed.cook;
    if (key !== saved.id.toLowerCase()) return failure('The cook id in the path and the body differ.', 422);
    const started = new Date(saved.started_at);
    if (!Number.isFinite(started.getTime())) return failure('Invalid start time.', 422);
    return this.db.transaction(() => {
      if (this.db.query('SELECT id FROM cooks WHERE id = ?', key).toArray().length) {
        return new Response(null, { status: 204, headers: noStore });
      }
      if (this.db.query<{ count: number }>('SELECT count(*) AS count FROM cooks').one().count >= 1000) {
        return failure('You have 1000 saved cooks. Forget an oven to make room.', 409);
      }
      this.db.query('INSERT INTO cooks VALUES (?, ?, ?, ?)', key, saved.equipment, started.toISOString(),
        JSON.stringify({ ...saved, id: key, started_at: started.toISOString() }));
      return new Response(null, { status: 204, headers: noStore });
    });
  }
}

const publicCompute = new Map([
  ['/api/chefs/sousvide/plan', { path: '/sousvide/plan', method: 'GET' }],
  ['/api/chefs/sousvide/calibrate', { path: '/sousvide/calibrate', method: 'POST' }],
  ['/api/chefs/sousvide/tune', { path: '/sousvide/tune', method: 'POST' }],
  ['/api/chefs/sousvide/alarm.ics', { path: '/sousvide/alarm.ics', method: 'GET' }],
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/health') return Response.json({ ok: true, app: 'chefs' }, { headers: noStore });
    if (path.startsWith('/_admin/')) return failure('Not found.', 404);
    const compute = publicCompute.get(path);
    if (compute) {
      if (request.method !== compute.method) return failure('Method not allowed.', 405);
      const target = new URL(compute.path, 'https://api.cozycommons.dev');
      target.search = url.search;
      try {
        return await fetch(target, {
          method: compute.method,
          body: compute.method === 'POST' ? request.body : undefined,
          headers: compute.method === 'POST' ? { 'Content-Type': 'application/json' } : {},
          redirect: 'error',
        });
      } catch {
        return failure('The sous vide planner is unavailable. Try again.', 503);
      }
    }
    const user = userId(request.headers.get('X-Commons-App-User'));
    const role = request.headers.get('X-Commons-App-Role');
    const verified = user && (role === 'owner' || role === 'contributor' || role === 'member') ? user : null;
    if (path === '/api/chefs/health') return Response.json({ user: verified, role: verified ? role : 'public' }, { headers: noStore });
    if (path === cooks || (path.startsWith(cooks + '/') && userId(path.slice(cooks.length + 1)))) {
      if (!verified) return failure('Sign in to keep your cooks.', 401);
      const expected = request.headers.get('X-Chefs-Account');
      if (expected !== null && expected !== verified) return failure('Your account changed. Reload Cozy Chefs.', 409);
      return userObject(env.CHEFS, verified).fetch(request);
    }
    if (path.startsWith('/api/')) return failure('Not found.', 404);
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
