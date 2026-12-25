import { DurableObject } from "cloudflare:workers";
import { SproutApp } from "./app";
import { directSqlExecutor } from "./direct-sql";
import { runSproutMigrations } from "./migrations";
import { route } from "./routing";
import { SpeechBrokerDO } from "./speechBroker";
import { sproutIndexes, sproutSchemaStatements, type SproutStorage, type SqlRow, type SqlValue } from "./storage";
import { SproutTableDO } from "./tableObject";

export { SpeechBrokerDO, SproutTableDO };

export interface Env {
  ASSETS: Fetcher;
  SPROUT: DurableObjectNamespace<SproutAppDO>;
  TABLES: DurableObjectNamespace<SproutTableDO>;
  SPEECH: DurableObjectNamespace<SpeechBrokerDO>;
  BLOBS?: R2Bucket;
  MIGRATION_TOKEN?: string;
  SPROUT_SPEECH_KEY_SHA256?: string;
}

export class SproutAppDO extends DurableObject<Env> {
  private readonly app: SproutApp;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const storage = this.ctx.storage;
    for (const stmt of sproutSchemaStatements) storage.sql.exec(stmt);
    for (const index of sproutIndexes) storage.sql.exec(index);
    const db: SproutStorage = {
      query<T extends SqlRow = SqlRow>(sql: string, ...bindings: SqlValue[]) {
        return storage.sql.exec<T>(sql, ...bindings).toArray();
      },
      transaction: (callback) => storage.transactionSync(callback),
    };
    runSproutMigrations(db);
    this.app = new SproutApp(
      db,
      env.MIGRATION_TOKEN,
      Date.now,
      directSqlExecutor(ctx),
      { tables: env.TABLES, speech: env.SPEECH },
    );
  }

  fetch(request: Request) {
    return this.app.fetch(request);
  }
}

export default { fetch: route } satisfies ExportedHandler<Env>;
