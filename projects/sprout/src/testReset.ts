import { json, learnerTables, type SproutStorage } from "./storage";

export const testResetPath = "/api/sprout/test/reset";

/** The edge drops this header from every caller and adds it only when the Apps manager says so. */
export function refuseTestReset(request: Request): Response | null {
  const confirmed = request.headers.get("X-Commons-App-Test-Account") === "1";
  if (!confirmed || request.headers.get("X-Commons-App-Caller") === "mcp") return json({ detail: "Test accounts only" }, 403);
  return request.method === "POST" ? null : json({ detail: "Method Not Allowed" }, 405);
}

/**
 * Makes one test account a new learner again and gives up their family seats. Nobody else's rows are touched.
 * The account stays in `migrated_users`, so its old object is never copied back, and `reset_at` keeps an old
 * family table that is copied later from giving it its seat back.
 */
export function resetLearner(storage: SproutStorage, userId: string, now: number): void {
  const nowIso = new Date(now).toISOString();
  storage.transaction(() => {
    for (const table of [...learnerTables, "table_completions", "table_members", "pending_tables"]) {
      storage.query(`DELETE FROM ${table} WHERE user_id = ?`, userId);
    }
    storage.query(
      `INSERT INTO migrated_users (user_id, migrated_at, reset_at) VALUES (?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET reset_at = excluded.reset_at`,
      userId, nowIso, nowIso,
    );
  });
}
