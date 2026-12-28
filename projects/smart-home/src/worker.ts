import type { UserId } from '@cozy/app';
import { singleton, userId } from '@cozy/app/http';
import { sqliteObject } from '@cozy/app/worker';
import { parseIntent, parseSync } from './commands.ts';
import { etagMatches, hasMigrationToken, HomeError, isBridgeToken, parseProfileUpdate, parseSnapshot } from './home.ts';
import { HomeStore, schema } from './storage.ts';

interface Env {
  ASSETS: Fetcher;
  SMART_HOME: DurableObjectNamespace<SmartHomeDO>;
  MIGRATION_TOKEN?: string;
}

const api = '/api/smart-home';
const bridgeLimits = new Map([[`${api}/ingest`, 512 * 1024], [`${api}/bridge/sync`, 8192]]);
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store', ...headers } });
const failure = (detail: string, status: number, headers?: Record<string, string>, code?: string) =>
  json({ detail, code }, status, headers);
const notFound = () => failure('Not found.', 404);

function identity(headers: Headers) {
  const user = userId(headers.get('X-Commons-App-User'));
  const role = headers.get('X-Commons-App-Role');
  return user && (role === 'owner' || role === 'contributor' || role === 'member') ? { user, role } : null;
}

/** The signed-in account, or why it may not use Smart Home. */
function authorize(request: Request): UserId | Response {
  const who = identity(request.headers);
  if (!who) return failure('Sign in to view your home.', 401);
  if (request.headers.get('X-Commons-App-Test-Account') === '1') return failure('Test accounts cannot use Smart Home.', 403);
  const expected = request.headers.get('X-Smart-Home-Account');
  if (expected !== null && expected !== who.user) return failure('Your account changed. Reload Smart Home.', 409, {}, 'account_changed');
  return who.user;
}

async function readJson(request: Request, limit: number): Promise<unknown> {
  const tooLarge = () => new HomeError('Request body too large.', 413, 'too_large');
  if (Number(request.headers.get('Content-Length')) > limit) throw tooLarge();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const reader = request.body?.getReader();
  let text = '', size = 0;
  try {
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error instanceof HomeError) throw error;
    throw new HomeError('Invalid JSON body.');
  }
}

export class SmartHomeDO extends sqliteObject<Env>({ schema }) {
  readonly #homes = new HomeStore(this.db);

  async fetch(request: Request): Promise<Response> {
    if (!this.ctx.id.equals(this.env.SMART_HOME.idFromName('singleton'))) return notFound();
    try {
      const path = new URL(request.url).pathname;
      if (path.startsWith('/_admin/')) return await this.#admin(request, path);
      const limit = bridgeLimits.get(path);
      return limit === undefined ? await this.#account(request, path) : await this.#bridge(request, path, limit);
    } catch (error) {
      if (!(error instanceof HomeError)) throw error;
      const headers: Record<string, string> = error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {};
      return failure(error.message, error.status, headers, error.code);
    }
  }

  async #admin(request: Request, path: string) {
    if (!hasMigrationToken(request, this.env.MIGRATION_TOKEN)) return notFound();
    const owner = userId(request.headers.get('X-Migration-User'));
    if (!owner) return failure('Valid X-Migration-User required.', 400);
    if (path === '/_admin/export' && request.method === 'GET') return json(this.#homes.export(owner));
    if (path === '/_admin/import' && request.method === 'POST') {
      return json(this.#homes.import(owner, await readJson(request, 16 * 1024 * 1024)));
    }
    return notFound();
  }

  async #bridge(request: Request, path: string, limit: number) {
    const token = request.headers.get('X-Cozy-Bridge-Token');
    const authenticate = () => isBridgeToken(token) ? this.#homes.bridge(token) : null;
    const refused = () => failure('Invalid bridge token.', 401);
    const caller = authenticate();
    if (!caller) return refused();
    if (request.method !== 'POST') return failure('Method not allowed.', 405, { Allow: 'POST' });
    const ingest = path === `${api}/ingest`;
    this.#homes.limit(ingest ? 'ingest' : 'sync', caller.owner, Date.now());
    const body = await readJson(request, limit);
    // The token can be rotated while a slow body arrives. Check it again before writing.
    const bridge = authenticate();
    if (!bridge) return refused();
    const now = Date.now();
    return json(ingest
      ? this.#homes.ingest(bridge, parseSnapshot(body, now), now)
      : this.#homes.sync(bridge, parseSync(body), now));
  }

  async #account(request: Request, path: string) {
    const owner = authorize(request);
    if (owner instanceof Response) return owner;
    const homes = this.#homes;
    const route = path.slice(api.length);
    const agent = request.headers.get('X-Commons-App-Caller') === 'mcp';
    const commandId = route.startsWith('/commands/') ? userId(route.slice('/commands/'.length)) : null;
    // Agents read devices and queue commands. Keys and layout stay with the signed-in browser.
    if (agent && route !== '/home' && route !== '/commands' && !commandId) return failure('Not available to agents.', 403);

    const state = ({ etag, payload }: ReturnType<HomeStore['state']>) => {
      const headers = { 'Cache-Control': 'private, no-store', ETag: etag };
      return request.method === 'GET' && etagMatches(request.headers.get('If-None-Match'), etag)
        ? new Response(null, { status: 304, headers }) : json(payload, 200, headers);
    };
    const one = (command: object | null) => command ? json({ command }) : failure('Command not found.', 404);
    const handlers: Record<string, () => Response | Promise<Response>> | null =
      route === '/state' ? { GET: () => state(homes.state(owner, Date.now())) }
      : route === '/profile' ? {
        PUT: async () => {
          const changes = parseProfileUpdate(await readJson(request, 256 * 1024));
          return state(homes.updateProfile(owner, changes, Date.now()));
        },
      }
      : route === '/token/rotate' ? { POST: () => json(homes.rotateToken(owner, Date.now())) }
      : route === '/token' ? {
        POST: () => json(homes.rotateToken(owner, Date.now())),
        DELETE: () => json(homes.revokeToken(owner, Date.now())),
      }
      : route === '/home' ? { GET: () => json(homes.home(owner)) }
      : route === '/commands' ? {
        GET: () => json({ commands: homes.commands(owner, Date.now()) }),
        POST: async () => {
          const intent = parseIntent(await readJson(request, 8192));
          const result = homes.enqueue(owner, { ...intent, client_id: agent ? intent.client_id : null }, Date.now());
          return json(result, result.replayed ? 200 : 201);
        },
      }
      : commandId ? {
        GET: () => one(homes.command(owner, commandId, Date.now())),
        DELETE: () => one(homes.cancel(owner, commandId, Date.now())),
      }
      : null;
    if (!handlers) return notFound();
    if (!Object.hasOwn(handlers, request.method)) {
      return failure('Method not allowed.', 405, { Allow: Object.keys(handlers).join(', ') });
    }
    return handlers[request.method]();
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/health') return json({ status: 'ok', app: 'smart-home' });
    if (path === '/_admin' || path.startsWith('/_admin/')) {
      return hasMigrationToken(request, env.MIGRATION_TOKEN) ? singleton(env.SMART_HOME).fetch(request) : notFound();
    }
    if (path === `${api}/health`) return json(identity(request.headers) ?? { user: null, role: 'public' });
    if (path !== '/api' && !path.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (!path.startsWith(`${api}/`)) return notFound();
    // Refuse signed-out callers and missing or malformed bridge keys here. A well-formed key that nobody holds still
    // reaches the Durable Object, because only its database can tell. It checks every caller again.
    if (bridgeLimits.has(path)) {
      if (!isBridgeToken(request.headers.get('X-Cozy-Bridge-Token'))) return failure('Invalid bridge token.', 401);
    } else {
      const account = authorize(request);
      if (account instanceof Response) return account;
    }
    return singleton(env.SMART_HOME).fetch(request);
  },
} satisfies ExportedHandler<Env>;
