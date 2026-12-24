import { DurableObject } from "cloudflare:workers";
import { SproutApp } from "./app";
import { directSqlExecutor } from "./direct-sql";
import { route } from "./routing";
import { sproutIndexes, sproutSchemaStatements, type SqlRow, type SqlValue } from "./storage";

export interface Env {
  ASSETS: Fetcher;
  SPROUT: DurableObjectNamespace<SproutAppDO>;
  BLOBS?: R2Bucket;
  MIGRATION_TOKEN?: string;
}

export class SproutAppDO extends DurableObject<Env> {
  private readonly app: SproutApp;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const storage = this.ctx.storage;
    for (const stmt of sproutSchemaStatements) storage.sql.exec(stmt);
    for (const index of sproutIndexes) storage.sql.exec(index);
    this.app = new SproutApp(
      {
        query<T extends SqlRow = SqlRow>(sql: string, ...bindings: SqlValue[]) {
          return storage.sql.exec<T>(sql, ...bindings).toArray();
        },
        transaction: (callback) => storage.transactionSync(callback),
      },
      env.MIGRATION_TOKEN,
      Date.now,
      directSqlExecutor(ctx),
    );
  }

  fetch(request: Request) {
    return this.app.fetch(request);
  }
}

export default { fetch: route } satisfies ExportedHandler<Env>;
