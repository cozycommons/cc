import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, expect } from "vitest";
import { SproutApp } from "../src/app";
import { runSproutMigrations } from "../src/migrations";
import { learnerTables, type SproutStorage, type SqlRow, type SqlValue } from "../src/storage";

export const LEARNER = "10000000-0000-4000-8000-0000000000d1";
export const NEIGHBOR = "10000000-0000-4000-8000-0000000000d2";
export const TOKEN = "test-token";

const references = (tables: readonly string[]) => new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE)\\s+(?:${tables.join("|")})\\b`, "g");
const learnerReferences = references([...learnerTables, "migrated_users", "pending_tables", "migration_skips"]);
const seatReferences = references(["table_members", "table_bites", "table_completions"]);

/** What is wrong with a query that could reach past `userId`, or null. Every use of a learner table needs its own `user_id`. */
export function scopeProblem(sql: string, bindings: readonly SqlValue[], userId: string): string | null {
  const count = (pattern: RegExp) => sql.match(pattern)?.length ?? 0;
  const learner = count(learnerReferences);
  if (learner > 0 && count(/\buser_id\b/g) < learner) return `A learner table is used without user_id: ${sql}`;
  if (learner > 0 && !bindings.includes(userId)) return `The learner is not bound: ${sql}`;
  if (count(seatReferences) > 0 && count(/\b(?:user_id|table_id)\b/g) === 0) return `A family table is used without an owner: ${sql}`;
  return null;
}

const problems: string[] = [];
// The app answers an error with a 500 or a 422, which a test might expect, so each problem also fails its test here.
afterEach(() => {
  expect(problems.splice(0)).toEqual([]);
});

/** SproutDO's storage in memory. `storage` is for the test itself. `app()` gets the guarded copy. */
export function memoryDatabase(now: number, { migrated = true } = {}) {
  const db = new DatabaseSync(":memory:");
  const inserts = new Map<string, StatementSync>();
  const planned = new Set<string>();
  const prepare = (sql: string) => {
    const statement = inserts.get(sql) ?? db.prepare(sql);
    if (sql.startsWith("INSERT")) inserts.set(sql, statement);
    return statement;
  };
  const storage: SproutStorage = {
    query: <T extends SqlRow>(sql: string, ...bindings: SqlValue[]) => prepare(sql).all(...bindings).map((row) => ({ ...row })) as T[],
    transaction(callback) {
      db.exec("BEGIN");
      try {
        const result = callback();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  if (migrated) runSproutMigrations(storage, now);

  /** Reading one learner must not read through everybody else's rows either. */
  function scanProblem(sql: string, bindings: SqlValue[]): string | null {
    if (planned.has(sql)) return null;
    planned.add(sql);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings).map(({ detail }) => String(detail));
    const scan = plan.find((step) => step.startsWith("SCAN") && !/^SCAN (?:json_each|source|\(|CONSTANT)/.test(step));
    return scan ? `${scan}: ${sql}` : null;
  }
  const guarded = (userId: string): SproutStorage => ({
    query(sql, ...bindings) {
      const problem = scopeProblem(sql, bindings, userId) ?? scanProblem(sql, bindings);
      if (problem) {
        problems.push(problem);
        throw new Error(problem);
      }
      return storage.query(sql, ...bindings);
    },
    transaction: storage.transaction,
  });
  const app = (userId = LEARNER) => new SproutApp(guarded(userId), userId, () => now, { migrationToken: TOKEN });
  return { storage, app, queries: planned };
}
