import { DurableObject } from 'cloudflare:workers';
import { blobRoutes, type BlobEnv } from './blobs.ts';
import { defineApp, type ActionContext, type App, type AppUser } from './index.ts';
import { singleton, userId, userObject } from './http.ts';

export interface AppEnv extends BlobEnv {
  APP: DurableObjectNamespace;
  ASSETS: Fetcher;
}

function identity(headers: Headers): AppUser | null {
  const id = userId(headers.get('X-Commons-App-User'));
  const role = headers.get('X-Commons-App-Role');
  if (!id || (role !== 'member' && role !== 'contributor' && role !== 'owner')) return null;
  return { id, role };
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store', ...headers } });
}

type Schema = Pick<App, 'schema' | 'migrations'>;

function migrate(storage: DurableObjectStorage, app: Schema) {
  const steps = [app.schema ?? '', ...(app.migrations ?? [])];
  storage.transactionSync(() => {
    const key = '_cozy_migrations';
    const history = storage.kv.get<string[]>(key) ?? [];
    if (history.some((statement, index) => steps[index] !== statement)) {
      throw new Error('Cozy migration history changed. Append a migration instead.');
    }
    for (const statement of steps.slice(history.length)) {
      if (statement.trim()) storage.sql.exec(statement);
    }
    if (steps.length !== history.length) storage.kv.put(key, steps);
  });
}

const actionPrefix = '/api/actions/';

const inputLimit = 1024 * 1024;

async function readInput(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return { error: json({ detail: 'Missing input' }, 400) };
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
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

export function sqliteObject<Env = Cloudflare.Env>(schema: Schema) {
  return class extends DurableObject<Env> {
    protected readonly db: ActionContext['db'];

    constructor(state: DurableObjectState, env: Env) {
      super(state, env);
      const { storage } = state;
      migrate(storage, schema);
      this.db = {
        query: (sql, ...bindings) => storage.sql.exec(sql, ...bindings),
        transaction: callback => storage.transactionSync(callback),
      };
    }
  };
}

export function createWorker(definition: App) {
  const app = defineApp(definition);

  class AppDO extends sqliteObject<AppEnv>(app) {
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

      return json(await operation.run({ user, db: this.db, state: this.ctx, caller }, parsed.data));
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
      if (env.BLOBS) {
        const blob = blobRoutes(env, request, user);
        if (blob) return blob;
      }
      if (path === `/api/${app.name}/health` && request.method === 'GET') {
        return json({ status: 'ok', user_id: user.id, role: user.role });
      }
      if (!path.startsWith(actionPrefix)) return json({ detail: 'Not found' }, 404);
      if (request.method !== 'POST') return json({ detail: 'Method not allowed' }, 405, { Allow: 'POST' });
      try {
        const object = app.scope === 'user' ? userObject(env.APP, user.id) : singleton(env.APP);
        return await object.fetch(request);
      } catch {
        return json({ detail: 'Action failed' }, 500);
      }
    },
  } satisfies ExportedHandler<AppEnv>;

  return { worker, AppDO };
}
