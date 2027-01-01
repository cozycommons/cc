import { DurableObject } from "cloudflare:workers";
import { kindOf, logExtraTables } from "./failures";
import { InvalidRow, json, learnerTables, putLearnerRow, sqlValue, type LearnerTable, type SproutStorage } from "./storage";
import type { Env } from "./worker";

/** A row as it was stored. The old SQL tool could write a BLOB into any column. */
export type LegacyRow = Record<string, SqlStorageValue>;

/** One learner's old object. A table that the object is too old to have is missing. */
export interface LegacyLearner {
  tables: Partial<Record<LearnerTable, LegacyRow[]>>;
  tableIds: string[];
}

export interface LegacyTable {
  table: LegacyRow;
  members: LegacyRow[];
  bites: LegacyRow[];
  completions: LegacyRow[];
}

/** Tables that the platform or an earlier release made. */
const INTERNAL_TABLE = /^(?:sqlite_|_cf_|__miniflare_|_legacy_sealed$|_sprout_migrations$)/;

/**
 * Storage from before SproutDO: one object per learner and one per family table. Nothing sends requests here any more.
 * These objects only hand their rows to SproutDO, and keep them. They never create tables, so an unused one stays empty.
 */
abstract class LegacyObject extends DurableObject<Env> {
  protected rows<T extends LegacyRow>(sql: string): T[] {
    return this.ctx.storage.sql.exec<T>(sql).toArray();
  }

  protected tableNames(object: "learner" | "table", known: readonly string[]): Set<string> {
    const names = this.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map(({ name }) => name);
    const extra = names.filter((name) => !known.includes(name) && !INTERNAL_TABLE.test(name)).length;
    if (extra > 0) logExtraTables(object, extra);
    return new Set(names);
  }

  /** Reads everything and records that it was handed over, in one step. */
  protected sealed<T>(read: () => T): T {
    return this.ctx.storage.transactionSync(() => {
      const { sql } = this.ctx.storage;
      sql.exec("CREATE TABLE IF NOT EXISTS _legacy_sealed (id INTEGER PRIMARY KEY CHECK (id = 1), sealed_at TEXT NOT NULL)");
      sql.exec("INSERT OR IGNORE INTO _legacy_sealed (id, sealed_at) VALUES (1, ?)", new Date().toISOString());
      return read();
    });
  }

  /**
   * An older Worker can still call while a release rolls out. A write is refused even before the copy,
   * because one that arrived after it would be lost. A read is told to try again, and reaches the new Worker.
   */
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ detail: "Sprout was updated. Reload and try again." }, 409);
    }
    return this.askAgain();
  }

  protected askAgain(): Response {
    const response = json({ detail: "Sprout was updated. Try again in a moment." }, 503);
    response.headers.set("Retry-After", "1");
    return response;
  }
}

export class SproutAppDO extends LegacyObject {
  /** Safe to repeat: the rows no longer change, so every call gives the same answer. */
  sealAndExportLegacy(userId: string): LegacyLearner {
    if (!this.ctx.id.equals(this.env.SPROUT.idFromName(`user:${userId}`))) throw new Error("Not the legacy object for this learner");
    const names = this.tableNames("learner", [...learnerTables, "my_tables"]);
    const present = learnerTables.filter((table) => names.has(table));
    if (present.length === 0) return { tables: {}, tableIds: [] };
    return this.sealed(() => ({
      tables: Object.fromEntries(present.map((table) => [table, this.rows(`SELECT * FROM ${table}`)])),
      tableIds: names.has("my_tables") ? this.rows<{ table_id: string }>("SELECT table_id FROM my_tables WHERE typeof(table_id) = 'text'").map((row) => row.table_id) : [],
    }));
  }
}

export class SproutTableDO extends LegacyObject {
  /** Null when this ID never had a family table, for example because a link was mistyped. */
  sealAndExportLegacy(tableId: string): LegacyTable | null {
    if (!this.ctx.id.equals(this.env.TABLES.idFromName(`table:${tableId}`))) throw new Error("Not the legacy object for this table");
    if (!this.tableNames("table", Object.keys(familyColumns)).has("tables") || this.rows("SELECT id FROM tables").length === 0) return null;
    return this.sealed(() => ({
      table: this.rows("SELECT * FROM tables")[0],
      members: this.rows("SELECT * FROM table_members"),
      bites: this.rows("SELECT * FROM table_bites"),
      completions: this.rows("SELECT * FROM table_completions"),
    }));
  }

  /** The older Worker sends every call here as a POST, and this one only reads. */
  async fetch(request: Request): Promise<Response> {
    return new URL(request.url).pathname === "/detail" ? this.askAgain() : super.fetch(request);
  }
}

const marked = (table: "migrated_users" | "migrated_tables", key: "user_id" | "table_id") => (storage: SproutStorage, id: string) =>
  storage.query(`SELECT 1 FROM ${table} WHERE ${key} = ?`, id).length > 0;

export const isLearnerCopied = marked("migrated_users", "user_id");
const isTableCopied = marked("migrated_tables", "table_id");

/** True for a table that was copied, and for one that was created here. */
export const hasTable = (storage: SproutStorage, tableId: string) =>
  isTableCopied(storage, tableId) || storage.query("SELECT 1 FROM tables WHERE id = ?", tableId).length > 0;

export const pendingTables = (storage: SproutStorage, userId: string) =>
  storage.query<{ table_id: string }>("SELECT table_id FROM pending_tables WHERE user_id = ?", userId).map((row) => row.table_id);

export function forgetPending(storage: SproutStorage, userId: string, tableId: string): void {
  storage.query("DELETE FROM pending_tables WHERE user_id = ? AND table_id = ?", userId, tableId);
}

/** Writes one old row. A row that the new tables can never hold is recorded and left behind, so it cannot stop the rest. */
function storeRow(storage: SproutStorage, userId: string, table: string, at: string, insert: () => void): boolean {
  try {
    insert();
    return true;
  } catch (error) {
    const reason = error instanceof InvalidRow ? "invalid_value" : kindOf(error) === "sql_constraint" ? "constraint" : null;
    if (!reason) throw error;
    storage.query("INSERT INTO migration_skips (user_id, table_name, reason, recorded_at) VALUES (?, ?, ?, ?)", userId, table, reason, at);
    return false;
  }
}

/** The old SQL tool could leave these IDs out. Nothing refers to them, so such a row gets a new one. */
const REPLACEABLE_IDS = new Set<LearnerTable>(["review_logs", "user_corpus", "tutor_sessions"]);

/** Call these inside a transaction. Each does nothing if another request finished the same copy first, or a reset came first. */
export function storeLearner(storage: SproutStorage, userId: string, { tables, tableIds }: LegacyLearner, at: string): void {
  if (isLearnerCopied(storage, userId)) return;
  for (const table of learnerTables) {
    for (const old of tables[table] ?? []) {
      const row = REPLACEABLE_IDS.has(table) && typeof old.id !== "string" ? { ...old, id: crypto.randomUUID() } : old;
      storeRow(storage, userId, table, at, () => putLearnerRow(storage, userId, table, row));
    }
  }
  storage.query("INSERT INTO migrated_users (user_id, migrated_at) VALUES (?, ?)", userId, at);
  for (const id of tableIds) {
    if (!hasTable(storage, id)) storage.query("INSERT INTO pending_tables (user_id, table_id) VALUES (?, ?)", userId, id);
  }
}

const familyColumns = {
  tables: ["name", "tz", "invite_hash", "created_by", "created_at"],
  table_members: ["user_id", "seat", "display_name", "avatar_id", "joined_at"],
  table_bites: ["day", "slot", "bite_id", "title"],
  table_completions: ["day", "slot", "user_id", "score", "completed_at"],
} as const;

export function storeTable(storage: SproutStorage, tableId: string, { table, members, bites, completions }: LegacyTable, at: string): void {
  if (hasTable(storage, tableId)) return;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const store = (name: keyof typeof familyColumns, row: LegacyRow) => {
    const columns = familyColumns[name];
    return storeRow(storage, text(row.user_id) || text(table.created_by), name, at, () => {
      storage.query(
        `INSERT INTO ${name} (${name === "tables" ? "id" : "table_id"}, ${columns.join(", ")}) VALUES (?${", ?".repeat(columns.length)})`,
        tableId, ...columns.map((column) => sqlValue(row[column])),
      );
    });
  };
  const wasReset = (userId: unknown) =>
    storage.query("SELECT 1 FROM migrated_users WHERE user_id = ? AND reset_at IS NOT NULL", text(userId)).length > 0;
  const gone = new Set([...new Set([...members, ...completions].map((row) => row.user_id))].filter(wasReset));

  if (store("tables", table)) {
    for (const row of members) if (!gone.has(row.user_id)) store("table_members", row);
    for (const row of bites) store("table_bites", row);
    for (const row of completions) if (!gone.has(row.user_id)) store("table_completions", row);
  }
  storage.query("INSERT INTO migrated_tables (table_id, migrated_at) VALUES (?, ?)", tableId, at);
}
