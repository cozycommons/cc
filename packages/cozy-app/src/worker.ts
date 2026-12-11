import { DurableObject } from 'cloudflare:workers';
import { defineApp, type ActionContext, type App, type AppUser, type UserId } from './index.ts';

export interface AppEnv {
  APP: DurableObjectNamespace;
  ASSETS: Fetcher;
}

function isUserId(value: string | null): value is UserId {
  return value !== null && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

function identity(headers: Headers): AppUser | null {
  const id = headers.get('X-Commons-App-User')?.toLowerCase() ?? null;
  const role = headers.get('X-Commons-App-Role');
  if (!isUserId(id) || (role !== 'member' && role !== 'contributor' && role !== 'owner')) return null;
  return { id, role };
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store', ...headers } });
}

function migrate(storage: DurableObjectStorage, app: App) {
  const steps = [app.schema ?? '', ...(app.migrations ?? [])];
  storage.transactionSync(() => {
    const sql = storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS _cozy_migrations (version INTEGER PRIMARY KEY, statement TEXT NOT NULL)');
    const history = sql.exec<{ version: number; statement: string }>(
      'SELECT version, statement FROM _cozy_migrations ORDER BY version',
    ).toArray();
    if (history.some(({version, statement}, index) => version !== index || steps[index] !== statement)) {
      throw new Error('Cozy migration history changed. Append a migration instead.');
    }
    for (const [version, statement] of steps.entries()) {
      if (version < history.length) continue;
      if (statement.trim()) sql.exec(statement);
      sql.exec('INSERT INTO _cozy_migrations (version, statement) VALUES (?, ?)', version, statement);
    }
  });
}

const actionPrefix = '/api/actions/';

const inputLimit = 1024 * 1024;

async function readInput(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return { error: json({ detail: 'Missing input' }, 400) };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > inputLimit) {
        await reader.cancel();
        return { error: json({ detail: 'Input too large' }, 413) };
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    const data: unknown = JSON.parse(text + decoder.decode());
    return { data };
  } catch {
    return { error: json({ detail: 'Invalid JSON' }, 400) };
  }
}

export function createWorker(definition: App) {
  const app = defineApp(definition);

  class AppDO extends DurableObject<AppEnv> {
    constructor(state: DurableObjectState, env: AppEnv) {
      super(state, env);
      migrate(state.storage, app);
    }

    async fetch(request: Request) {
      const user = identity(request.headers);
      if (!user) return json({ detail: 'Authentication required' }, 401);
      const caller = request.headers.get('X-Commons-App-Caller') === 'mcp' ? 'mcp' : 'browser';
      const name = new URL(request.url).pathname.slice(actionPrefix.length);
      if (!Object.hasOwn(app.actions, name)) return json({ detail: 'Not found' }, 404);
      const operation = app.actions[name];
      if (operation.roles && !operation.roles.includes(user.role)) return json({ detail: 'Forbidden' }, 403);
      if (caller === 'mcp' && !operation.mcp) return json({ detail: 'Forbidden' }, 403);

      const body = await readInput(request);
      if (body.error) return body.error;
      const parsed = operation.input.safeParse(body.data);
      if (!parsed.success) return json({ detail: 'Invalid input' }, 400);

      const storage = this.ctx.storage;
      const db: ActionContext['db'] = {
        query: (sql, ...bindings) => storage.sql.exec(sql, ...bindings),
        transaction: callback => storage.transactionSync(callback),
      };
      return json(await operation.run({ user, db, state: this.ctx, caller }, parsed.data));
    }
  }

  const worker = {
    async fetch(request, env) {
      const path = new URL(request.url).pathname;
      if (path === '/health' && request.method === 'GET') return json({ status: 'ok' });
      if (path.startsWith('/_admin/')) return json({ detail: 'Not found' }, 404);
      if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);

      const user = identity(request.headers);
      if (!user) return json({ detail: 'Authentication required' }, 401);
      if (path === `/api/${app.name}/health` && request.method === 'GET') {
        return json({ status: 'ok', user_id: user.id, role: user.role });
      }
      if (!path.startsWith(actionPrefix)) return json({ detail: 'Not found' }, 404);
      if (request.method !== 'POST') return json({ detail: 'Method not allowed' }, 405, { Allow: 'POST' });
      const key = app.scope === 'user' ? `user:${user.id}` : 'singleton';
      try {
        return await env.APP.getByName(key).fetch(request);
      } catch {
        return json({ detail: 'Action failed' }, 500);
      }
    },
  } satisfies ExportedHandler<AppEnv>;

  return { worker, AppDO };
}
