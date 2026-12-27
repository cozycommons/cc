import { DurableObject } from "cloudflare:workers";
import { SproutApp } from "./app";
import { directSqlExecutor } from "./direct-sql";
import { logFailure, startTwice, unavailable } from "./failures";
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
  private app?: SproutApp;

  private start(): SproutApp {
    const { ctx, env } = this;
    const { storage } = ctx;
    for (const stmt of sproutSchemaStatements) storage.sql.exec(stmt);
    for (const index of sproutIndexes) storage.sql.exec(index);
    const db: SproutStorage = {
      query<T extends SqlRow = SqlRow>(sql: string, ...bindings: SqlValue[]) {
        return storage.sql.exec<T>(sql, ...bindings).toArray();
      },
      transaction: (callback) => storage.transactionSync(callback),
    };
    runSproutMigrations(db);
    return new SproutApp(
      db,
      env.MIGRATION_TOKEN,
      Date.now,
      directSqlExecutor(ctx),
      { tables: env.TABLES, speech: env.SPEECH },
    );
  }

  async fetch(request: Request): Promise<Response> {
    try {
      this.app ??= startTwice(() => this.start());
    } catch (error) {
      logFailure("startup", error, { status: 503 }, request);
      return unavailable();
    }
    return this.app.fetch(request);
  }
}

export default { fetch: route } satisfies ExportedHandler<Env>;
