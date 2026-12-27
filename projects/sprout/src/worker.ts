import { DurableObject } from "cloudflare:workers";
import { SproutApp } from "./app";
import { directSqlExecutor } from "./direct-sql";
import { failureResponse, logFailure, READ_AGAIN_S, startTwice, unavailable } from "./failures";
import { runSproutMigrations } from "./migrations";
import { route } from "./routing";
import { SpeechBrokerDO } from "./speechBroker";
import { json, sproutIndexes, sproutSchemaStatements, type SproutStorage, type SqlRow, type SqlValue } from "./storage";
import { SproutTableDO } from "./tableObject";
import { leaveTables } from "./routes/table";
import { refuseTestReset, testResetPath } from "./testReset";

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

  /** The playtest overrides this to move through days. */
  protected now(): number {
    return Date.now();
  }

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
      () => this.now(),
      directSqlExecutor(ctx),
      { tables: env.TABLES, speech: env.SPEECH },
    );
  }

  async fetch(request: Request): Promise<Response> {
    try {
      this.app ??= startTwice(() => this.start());
    } catch (error) {
      logFailure("startup", error, { status: 503 }, request);
      return unavailable(READ_AGAIN_S);
    }
    if (new URL(request.url).pathname === testResetPath) return this.reset(request);
    return this.app.fetch(request);
  }

  /** Makes a test account a new learner again. Its next request creates and migrates empty storage. */
  private async reset(request: Request): Promise<Response> {
    const refusal = refuseTestReset(request);
    if (refusal) return refusal;
    const { ctx, env } = this;
    try {
      await leaveTables(ctx.storage.sql, env.TABLES, request.headers.get("X-Commons-App-User")?.toLowerCase() ?? "");
      await ctx.blockConcurrencyWhile(async () => {
        this.app = undefined;
        await ctx.storage.deleteAll();
      });
    } catch (error) {
      return failureResponse(error, request);
    }
    return json({ reset: true });
  }
}

export default { fetch: route } satisfies ExportedHandler<Env>;
