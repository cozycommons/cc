import { DurableObject } from "cloudflare:workers";
import { userId as readUserId } from "@cozy/app/http";
import { SproutApp } from "./app";
import { failureResponse, logFailure, READ_AGAIN_S, startTwice, unavailable } from "./failures";
import {
  forgetPending, hasTable, isLearnerCopied, pendingTables, SproutAppDO, SproutTableDO, storeLearner, storeTable, type LegacyLearner, type LegacyTable,
} from "./legacy";
import { runSproutMigrations } from "./migrations";
import { route } from "./routing";
import { SpeechBrokerDO } from "./speechBroker";
import { hasMigrationToken, json, type SproutStorage, type SqlRow, type SqlValue } from "./storage";
import { refuseTestReset, testResetPath } from "./testReset";

export { SpeechBrokerDO, SproutAppDO, SproutTableDO };

export interface Env {
  ASSETS: Fetcher;
  APP: DurableObjectNamespace<SproutDO>;
  /** Old storage, one object per learner and per family table. SproutDO copies each one the first time it is needed. */
  SPROUT: DurableObjectNamespace<SproutAppDO>;
  TABLES: DurableObjectNamespace<SproutTableDO>;
  SPEECH: DurableObjectNamespace<SpeechBrokerDO>;
  BLOBS?: R2Bucket;
  MIGRATION_TOKEN?: string;
  SPROUT_SPEECH_KEY_SHA256?: string;
}

/** An old object did not answer. Nothing was marked as copied, so asking again is safe. */
class CopyFailed extends Error {
  readonly retryable = true;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "", { cause });
  }
}

/** Wrap only the call to an old object. A failure to store its rows here is not cured by asking again. */
async function answered<T>(ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    throw new CopyFailed(error);
  }
}

/** Requests for the same ID share one run. Requests for other IDs never wait for it. */
function once<T>(running: Map<string, Promise<T>>, id: string, start: () => Promise<T>): Promise<T> {
  const pending = running.get(id);
  if (pending) return pending;
  const started = start().finally(() => running.delete(id));
  running.set(id, started);
  return started;
}

const MISSING_TABLES = 512;

/** Every learner and family table, in one object. */
export class SproutDO extends DurableObject<Env> {
  #db?: SproutStorage;
  readonly #userMigrations = new Map<string, Promise<void>>();
  readonly #tableExports = new Map<string, Promise<LegacyTable | null>>();
  /** IDs with no old family table, so a repeated bad link asks once. Old objects create no tables, so this stays true. */
  readonly #missingTables = new Set<string>();

  /** The playtest overrides this to move through days. It reads the request, because learners' requests overlap here. */
  protected now(_request: Request): number {
    return Date.now();
  }

  #open(): SproutStorage {
    const { storage } = this.ctx;
    const db: SproutStorage = {
      query<T extends SqlRow = SqlRow>(sql: string, ...bindings: SqlValue[]) {
        return storage.sql.exec<T>(sql, ...bindings).toArray();
      },
      transaction: (callback) => storage.transactionSync(callback),
    };
    runSproutMigrations(db);
    return db;
  }

  /** The old object refuses writes from here on. */
  #exportLearner(userId: string): Promise<LegacyLearner> {
    return answered(() => this.env.SPROUT.getByName(`user:${userId}`).sealAndExportLegacy(userId));
  }

  #exportTable(tableId: string): Promise<LegacyTable | null> {
    return once(this.#tableExports, tableId, () =>
      answered(() => this.env.TABLES.getByName(`table:${tableId}`).sealAndExportLegacy(tableId)));
  }

  async #migrateUser(db: SproutStorage, userId: string): Promise<void> {
    if (isLearnerCopied(db, userId)) return;
    await once(this.#userMigrations, userId, async () => {
      const learner = await this.#exportLearner(userId);
      db.transaction(() => storeLearner(db, userId, learner, new Date().toISOString()));
      await this.#migratePending(db, userId);
    });
  }

  /** Never throws for one table, so a family table that cannot be read does not lock out its members. */
  async #migratePending(db: SproutStorage, userId: string): Promise<void> {
    const results = await Promise.allSettled(pendingTables(db, userId).map((id) => this.#migrateTable(db, userId, id)));
    for (const result of results) if (result.status === "rejected") logFailure("object", result.reason, { retrying: true });
  }

  async #migrateTable(db: SproutStorage, userId: string, tableId: string): Promise<void> {
    if (!hasTable(db, tableId) && !this.#missingTables.has(tableId)) {
      const table = await this.#exportTable(tableId);
      if (table) db.transaction(() => storeTable(db, tableId, table, new Date().toISOString()));
      else this.#rememberMissing(tableId);
    }
    forgetPending(db, userId, tableId);
  }

  #rememberMissing(tableId: string): void {
    const [oldest] = this.#missingTables;
    if (this.#missingTables.size >= MISSING_TABLES) this.#missingTables.delete(oldest);
    this.#missingTables.add(tableId);
  }

  async fetch(request: Request): Promise<Response> {
    const { ctx, env } = this;
    if (!ctx.id.equals(env.APP.idFromName("singleton"))) return json({ detail: "Not Found" }, 404);
    const path = new URL(request.url).pathname;
    const admin = path.startsWith("/_admin/");
    if (admin && !hasMigrationToken(request, env.MIGRATION_TOKEN)) return json({ detail: "Not Found" }, 404);
    const userId = readUserId(request.headers.get(admin ? "X-Migration-User" : "X-Commons-App-User"));
    if (!userId) {
      return admin ? json({ detail: "Valid X-Migration-User required" }, 400) : json({ detail: "Authentication required" }, 401);
    }

    try {
      this.#db ??= startTwice(() => this.#open());
    } catch (error) {
      logFailure("startup", error, { status: 503 }, request);
      return unavailable(READ_AGAIN_S);
    }
    const db = this.#db;
    try {
      // A reset throws the old rows away, so it only seals them. No family table has to answer first.
      if (path !== testResetPath || refuseTestReset(request)) await this.#migrateUser(db, userId);
      else if (!isLearnerCopied(db, userId)) await this.#exportLearner(userId);
    } catch (error) {
      return failureResponse(error, request);
    }
    return new SproutApp(db, userId, () => this.now(request), {
      migrationToken: env.MIGRATION_TOKEN,
      openTables: {
        one: (tableId) => this.#migrateTable(db, userId, tableId),
        pending: () => this.#migratePending(db, userId),
      },
    }).fetch(request);
  }
}

export default { fetch: route } satisfies ExportedHandler<Env>;
