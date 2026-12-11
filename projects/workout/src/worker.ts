import { sqliteObject } from '@cozy/app/worker';
import { WorkoutApp } from './app';
import { directSqlExecutor } from './direct-sql';
import { route } from './routing';
import { json, workoutSchema, workoutIndexes } from './storage';

interface Env {
  ASSETS: Fetcher;
  WORKOUT: DurableObjectNamespace<WorkoutAppDO>;
  MIGRATION_TOKEN?: string;
}

export class WorkoutAppDO extends sqliteObject<Env>({
  schema: workoutSchema,
  migrations: workoutIndexes,
}) {
  private readonly app: WorkoutApp;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const db = this.db;
    this.app = new WorkoutApp({
      query<T extends Record<string, string | number | null>>(sql: string, ...bindings: (string | number | null)[]) {
        return db.query<T>(sql, ...bindings).toArray();
      },
      transaction: db.transaction,
    }, env.MIGRATION_TOKEN, Date.now, directSqlExecutor(ctx));
  }

  fetch(request: Request) {
    if (request.method === 'GET' && new URL(request.url).pathname === '/workout/health') {
      return json({ status: 'ok', user_id: request.headers.get('X-Commons-App-User')?.toLowerCase() });
    }
    return this.app.fetch(request);
  }
}

export default { fetch: route } satisfies ExportedHandler<Env>;
