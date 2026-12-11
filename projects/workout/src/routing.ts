import { userId, userObject } from '@cozy/app/http';
import { acceptsDirectSql, directSqlPath } from './direct-sql';
import { hasMigrationToken, json } from './storage';

interface RoutingEnv {
  ASSETS: Pick<Fetcher, 'fetch'>;
  WORKOUT: { getByName(name: string): Pick<Fetcher, 'fetch'> };
  MIGRATION_TOKEN?: string;
}

export function route(request: Request, env: RoutingEnv) {
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && path === '/health') return json({ status: 'ok' });

  if (path.startsWith('/_admin/')) {
    if (!hasMigrationToken(request, env.MIGRATION_TOKEN)) return json({ detail: 'Not Found' }, 404);
    const migrationUser = userId(request.headers.get('X-Migration-User'));
    if (!migrationUser) return json({ detail: 'Valid X-Migration-User required' }, 400);
    return userObject(env.WORKOUT, migrationUser).fetch(request);
  }

  if (path === directSqlPath && !acceptsDirectSql(request)) return json({ detail: 'Not Found' }, 404);

  if (path.startsWith('/api/workout/') || path.startsWith('/workout/')) {
    const name = userId(request.headers.get('X-Commons-App-User'));
    if (!name) return json({ detail: 'Authentication required' }, 401);
    const browserAccount = request.headers.get('X-Workout-Account');
    if (browserAccount !== null && browserAccount !== name) {
      return json({ detail: 'Authentication required' }, 401);
    }
    return userObject(env.WORKOUT, name).fetch(request);
  }

  return env.ASSETS.fetch(request);
}
