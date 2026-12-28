import type { UserId } from "@cozy/app";
import { publicRoutes, singleton, userId } from "@cozy/app/http";
import { sqliteObject } from "@cozy/app/worker";
import * as z from "zod/mini";

interface Env {
  ASSETS: Fetcher;
  RHINO_RUSH: DurableObjectNamespace<RhinoRushDO>;
}

const keptRuns = 500;
const listedRuns = 10;
const windowMs = 10 * 60_000;
const windowRuns = 30;
const bodyLimit = 1024;

const runSchema = z.strictObject({
  level: z.int().check(z.minimum(1), z.maximum(14)),
  score: z.int().check(z.minimum(0), z.maximum(1_000_000)),
  duration_ms: z.int().check(z.minimum(1), z.maximum(24 * 60 * 60_000)),
});
type Run = z.infer<typeof runSchema>;
type SavedRun = Run & { recorded_at: number };
type Stats = { runs: number; best_score: number; furthest_level: number };

// Runs carry no player. `recorders` only backs the rate limit. Any player's next save deletes its rows older than
// the window, so without another save they stay.
export class RhinoRushDO extends sqliteObject<Env>({
  schema: `
    CREATE TABLE runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level INTEGER NOT NULL,
      score INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL
    );
    CREATE TABLE recorders (user_id TEXT NOT NULL, recorded_at INTEGER NOT NULL);
    CREATE INDEX idx_recorders_window ON recorders (user_id, recorded_at);
    CREATE INDEX idx_recorders_expiry ON recorders (recorded_at);
    CREATE TABLE stats (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      runs INTEGER NOT NULL,
      best_score INTEGER NOT NULL,
      furthest_level INTEGER NOT NULL
    );
    INSERT INTO stats (id, runs, best_score, furthest_level) VALUES (1, 0, 0, 0);
  `,
}) {
  #assertSingleton() {
    if (!this.ctx.id.equals(this.env.RHINO_RUSH.idFromName("singleton"))) {
      throw new Error("Not the Rhino Rush singleton.");
    }
  }

  scores() {
    this.#assertSingleton();
    const list = (order: string) => this.db.query<SavedRun>(
      `SELECT level, score, duration_ms, recorded_at FROM runs ORDER BY ${order} LIMIT ?`, listedRuns,
    ).toArray();
    return {
      stats: this.db.query<Stats>("SELECT runs, best_score, furthest_level FROM stats WHERE id = 1").one(),
      top: list("level DESC, score DESC, duration_ms, id"),
      recent: list("id DESC"),
    };
  }

  /** Saves a run and returns 0, or returns the seconds to wait when this player has saved too many. */
  record(user: UserId, run: Run): number {
    this.#assertSingleton();
    const now = Date.now();
    return this.db.transaction(() => {
      this.db.query("DELETE FROM recorders WHERE recorded_at <= ?", now - windowMs);
      const { count, oldest } = this.db.query<{ count: number; oldest: number | null }>(
        "SELECT count(*) AS count, min(recorded_at) AS oldest FROM recorders WHERE user_id = ?", user,
      ).one();
      if (oldest !== null && count >= windowRuns) return Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));

      this.db.query("INSERT INTO recorders (user_id, recorded_at) VALUES (?, ?)", user, now);
      const { id } = this.db.query<{ id: number }>(
        "INSERT INTO runs (level, score, duration_ms, recorded_at) VALUES (?, ?, ?, ?) RETURNING id",
        run.level, run.score, run.duration_ms, now,
      ).one();
      this.db.query("DELETE FROM runs WHERE id <= ?", id - keptRuns);
      this.db.query(
        `UPDATE stats SET runs = runs + 1, best_score = max(best_score, ?), furthest_level = max(furthest_level, ?)
          WHERE id = 1`,
        run.score, run.level,
      );
      return 0;
    });
  }
}

const noStore = { "Cache-Control": "no-store" };
const failure = (detail: string, status: number, headers: Record<string, string> = {}) =>
  Response.json({ detail }, { status, headers: { ...noStore, ...headers } });

/** The signed-in player the edge vouches for, or null for a guest or malformed identity. */
function verifiedPlayer(request: Request) {
  const id = userId(request.headers.get("X-Commons-App-User"));
  const role = request.headers.get("X-Commons-App-Role");
  if (!id || (role !== "member" && role !== "contributor" && role !== "owner")) return null;
  return { id, role };
}

async function readRun(request: Request): Promise<Run | Response> {
  const reader = request.body?.getReader();
  if (!reader) return failure("Missing run.", 422);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > bodyLimit) {
        await reader.cancel();
        return failure("Run is too large.", 413);
      }
      text += decoder.decode(value, { stream: true });
    }
    return runSchema.parse(JSON.parse(text + decoder.decode()));
  } catch {
    return failure("Invalid run.", 422);
  }
}

async function saveRun(request: Request, env: Env) {
  const player = verifiedPlayer(request);
  if (!player) return failure("Sign in to save your runs.", 401);
  // The page names the account it shows, so a run never lands on one switched to in another tab.
  const expected = request.headers.get("X-Rhino-Account");
  if (expected !== null && userId(expected) !== player.id) return failure("Your account changed.", 409);
  const run = await readRun(request);
  if (run instanceof Response) return run;
  const wait = await singleton(env.RHINO_RUSH).record(player.id, run);
  if (wait) return failure("Too many runs. Try again later.", 429, { "Retry-After": String(wait) });
  return Response.json({ ok: true }, { status: 201, headers: noStore });
}

export default publicRoutes<Env>({
  "/health": { GET: () => Response.json({ ok: true, app: "rhino-rush" }, { headers: noStore }) },
  "/api/rhino-rush/health": {
    GET: (request) => {
      const player = verifiedPlayer(request);
      return Response.json({ user_id: player?.id ?? null, role: player?.role ?? "public" }, { headers: noStore });
    },
  },
  "/api/rhino-rush/scores": {
    GET: async (_, env) => Response.json(await singleton(env.RHINO_RUSH).scores(), { headers: noStore }),
    POST: saveRun,
  },
}, { rejectUnknownApi: true });
