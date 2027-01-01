import type { UserId } from './index.ts';

export function userId(raw: string | null): UserId | null {
  const value = raw?.toLowerCase();
  return value && isUserId(value) ? value : null;
}

function isUserId(value: string): value is UserId {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

export function userObject<T>(namespace: { getByName(key: string): T }, id: UserId) {
  return namespace.getByName(`user:${id}`);
}

export function singleton<T>(namespace: { getByName(key: string): T }) {
  return namespace.getByName('singleton');
}

type PublicRoutes<Env> = Record<string, Record<string, (request: Request, env: Env) => Response | Promise<Response>>>;

export function publicRoutes<Env extends { ASSETS: Fetcher }>(
  routes: PublicRoutes<Env>,
  options: { head?: boolean; rejectUnknownApi?: boolean } = {},
) {
  const headers = { 'Cache-Control': 'no-store' };
  return {
    async fetch(request, env) {
      const path = new URL(request.url).pathname;
      const methods = routes[path];
      if (!methods) {
        if (options.rejectUnknownApi && path.startsWith('/api/')) {
          return Response.json({ detail: 'Not found.' }, { status: 404, headers });
        }
        return env.ASSETS.fetch(request);
      }
      const head = options.head && request.method === 'HEAD';
      const method = head ? 'GET' : request.method;
      if (!Object.hasOwn(methods, method)) {
        const allow = Object.keys(methods);
        if (options.head && methods.GET) allow.push('HEAD');
        return Response.json({ detail: 'Method not allowed.' }, {
          status: 405, headers: { ...headers, Allow: allow.join(', ') },
        });
      }
      const response = await methods[method](request, env);
      if (!head) return response;
      await response.body?.cancel();
      return new Response(null, response);
    },
  } satisfies ExportedHandler<Env>;
}
