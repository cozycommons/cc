import type { UserId } from '@cozy/app';
import { singleton, userId } from '@cozy/app/http';
import { sqliteObject } from '@cozy/app/worker';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ApiError, MapleStore, schema } from './storage.ts';

interface Env {
  ASSETS: Fetcher;
  MAPLE: DurableObjectNamespace<MapleDO>;
  MIGRATION_TOKEN?: string;
}

const api = '/api/maple';
const ingestPath = `${api}/ingest/exp-runs`;
const adminMethods: Record<string, string> = { '/_admin/export': 'GET', '/_admin/import': 'POST' };
const bodyLimit = 256 * 1024;

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', ...headers } });
const failure = (detail: string, status: number, headers?: Record<string, string>, code?: string) =>
  json({ detail, ...(code ? { code } : {}) }, status, headers);
const notFound = () => failure('Not found.', 404);
const notAllowed = (...methods: string[]) => failure('Method not allowed.', 405, { Allow: methods.join(', ') });
const badToken = () => failure('Invalid telemetry token.', 401);

const digest = (value: string) => createHash('sha256').update(value).digest();
const telemetryToken = (request: Request) => {
  const token = request.headers.get('X-Cozy-Bridge-Token');
  return token && /^ccm_[\w-]{43}$/.test(token) ? token : null;
};

function identity(headers: Headers) {
  const user = userId(headers.get('X-Commons-App-User'));
  const role = headers.get('X-Commons-App-Role');
  return user && (role === 'owner' || role === 'contributor' || role === 'member') ? { user, role } : null;
}

type Caller = { kind: 'admin' | 'member'; user: UserId } | { kind: 'shipper'; token: string };

/** Who is asking, or the refusal to send. The Durable Object still has to look a telemetry token up. */
function authenticate(request: Request, path: string, migrationToken?: string): Caller | Response {
  if (path === '/_admin' || path.startsWith('/_admin/')) {
    const supplied = digest(request.headers.get('Authorization') ?? '');
    if (!migrationToken || !timingSafeEqual(supplied, digest(`Bearer ${migrationToken}`))) return notFound();
    const user = userId(request.headers.get('X-Migration-User'));
    return user ? { kind: 'admin', user } : failure('Valid X-Migration-User required.', 400);
  }
  if (path === ingestPath) {
    const token = telemetryToken(request);
    return token ? { kind: 'shipper', token } : badToken();
  }
  const who = identity(request.headers);
  if (!who) return failure('Sign in to see your training.', 401);
  const expected = request.headers.get('X-Maple-Account');
  if (expected !== null && expected !== who.user) return failure('Your account changed. Reload the page.', 409, {}, 'account_changed');
  return { kind: 'member', user: who.user };
}

async function readJson(request: Request): Promise<unknown> {
  const tooLarge = () => new ApiError('Request body too large.', 413);
  if (Number(request.headers.get('Content-Length')) > bodyLimit) throw tooLarge();
  const reader = request.body?.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  try {
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > bodyLimit) {
        await reader.cancel();
        throw tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('Invalid JSON body.', 422);
  }
}

function integer(params: URLSearchParams, name: string) {
  const raw = params.get(name);
  if (raw === null) return null;
  if (!/^-?\d{1,9}$/.test(raw)) throw new ApiError(`${name} must be an integer.`, 422);
  return Number(raw);
}

export class MapleDO extends sqliteObject<Env>({ schema }) {
  readonly #store = new MapleStore(this.db);

  async fetch(request: Request): Promise<Response> {
    if (!this.ctx.id.equals(this.env.MAPLE.idFromName('singleton'))) return notFound();
    const url = new URL(request.url);
    try {
      const caller = authenticate(request, url.pathname, this.env.MIGRATION_TOKEN);
      if (caller instanceof Response) return caller;
      switch (caller.kind) {
        case 'admin': return await this.#admin(request, url, caller.user);
        case 'shipper': return await this.#ingest(request, caller.token);
        case 'member': return await this.#member(request, url, caller.user);
      }
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      const { retryAfter, code } = error.extra;
      return failure(error.message, error.status, retryAfter ? { 'Retry-After': String(retryAfter) } : {}, code);
    }
  }

  async #admin(request: Request, url: URL, user: UserId) {
    const method = Object.hasOwn(adminMethods, url.pathname) ? adminMethods[url.pathname] : null;
    if (!method) return notFound();
    if (request.method !== method) return notAllowed(method);
    const readonly = url.searchParams.get('readonly') === '1';
    return method === 'GET'
      ? json({ readonly, ...this.#store.export(user, url.searchParams.get('after') ?? '') })
      : json(this.#store.import(user, await readJson(request), readonly, Date.now()));
  }

  async #ingest(request: Request, token: string) {
    const account = this.#store.bridge(token);
    if (!account) return badToken();
    if (request.method !== 'POST') return notAllowed('POST');
    this.#store.limitIngest(account.id, Date.now());
    const body = await readJson(request);
    // The token can be replaced while a slow body arrives, so check it again before writing.
    return this.#store.bridge(token)?.id === account.id ? json(this.#store.ingest(account, body, Date.now())) : badToken();
  }

  async #member(request: Request, url: URL, user: UserId) {
    const store = this.#store;
    const now = Date.now();
    const { searchParams: params } = url;
    const [resource, id, action, ...rest] = url.pathname.slice(api.length + 1).split('/');
    const refuse = (...methods: string[]) => methods.includes(request.method) ? null : notAllowed(...methods);

    if (id === undefined && (resource === 'runs' || resource === 'summary' || resource === 'me')) {
      const refused = refuse('GET');
      if (refused) return refused;
      // A telemetry token beside the sign-in narrows the answer to its own account, which must be this person's.
      const token = request.headers.has('X-Cozy-Bridge-Token');
      const known = telemetryToken(request);
      const bridge = known ? store.bridge(known) : null;
      if ((token || resource === 'me') && bridge?.owner !== user) return badToken();
      const scope = bridge ? { account: bridge.id } : { owner: user };
      if (resource === 'me') return json({ id: bridge?.id, label: bridge?.label });
      const level = integer(params, 'level');
      if (resource === 'summary') return json(store.summary(scope, level));
      const limit = integer(params, 'limit') ?? 25;
      if (limit < 1 || limit > 200) throw new ApiError('limit must be from 1 to 200.', 422);
      return json({ runs: store.runs(scope, { limit, level, map: params.get('map') || null }) });
    }

    if (resource !== 'tokens' || rest.length) return notFound();
    // Agents read training. Tokens stay with the signed-in browser.
    if (request.headers.get('X-Commons-App-Caller') === 'mcp') return failure('Not available to agents.', 403);
    if (id === undefined) {
      const refused = refuse('GET', 'POST');
      if (refused) return refused;
      return request.method === 'GET'
        ? json({ tokens: store.accounts(user) }) : json(store.createAccount(user, await readJson(request), now), 201);
    }
    const account = userId(id);
    const changes: Record<string, [method: string, (key: UserId) => object | null]> = {
      '': ['DELETE', (key) => store.deleteAccount(user, key, now)],
      rotate: ['POST', (key) => store.rotate(user, key, now)],
      revoke: ['POST', (key) => store.revoke(user, key, now)],
    };
    if (!account || !Object.hasOwn(changes, action ?? '')) return notFound();
    const [method, change] = changes[action ?? ''];
    const changed = refuse(method) ?? change(account);
    return changed instanceof Response ? changed : changed ? json(changed) : notFound();
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/health') return json({ ok: true, app: 'maple' });
    if (path === `${api}/health`) return json(identity(request.headers) ?? { user: null, role: 'public' });
    const isAdmin = path === '/_admin' || path.startsWith('/_admin/');
    if (!isAdmin) {
      if (path !== '/api' && !path.startsWith('/api/')) return env.ASSETS.fetch(request);
      if (!path.startsWith(`${api}/`)) return notFound();
    }
    // Refuse here what needs no database. The Durable Object checks every caller again.
    const caller = authenticate(request, path, env.MIGRATION_TOKEN);
    return caller instanceof Response ? caller : singleton(env.MAPLE).fetch(request);
  },
} satisfies ExportedHandler<Env>;
