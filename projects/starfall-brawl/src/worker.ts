import { publicRoutes, singleton, userId } from "@cozy/app/http";
import { sqliteObject } from "@cozy/app/worker";
import * as z from "zod/mini";
import { ROSTER } from "./fighters.js";
import { STAGES } from "./sim.js";

interface Env {
  ASSETS: Fetcher;
  STARFALL: DurableObjectNamespace<StarfallDO>;
}

const LIMITS = {
  bodyBytes: 1024,
  storedMatches: 500,
  recentMatches: 20,
  matchesPerWindow: 30,
  windowMs: 10 * 60_000,
};

const fighterIds = ROSTER.map((fighter) => fighter.id);
const fighter = z.enum(fighterIds);
const matchSchema = z.strictObject({
  fighters: z.tuple([fighter, fighter]),
  winner: z.nullable(z.literal([0, 1])),
  cpu: z.int().check(z.minimum(0), z.maximum(9)),
  stage: z.enum(STAGES.map((stage) => stage.id)),
  seconds: z.int().check(z.minimum(0), z.maximum(3600)),
});

type Match = z.infer<typeof matchSchema>;
type MatchRow = {
  p1: string;
  p2: string;
  winner: number | null;
  cpu: number;
  stage: string;
  seconds: number;
  played_at: number;
};
const roleSchema = z.enum(["member", "contributor", "owner"]);

type FighterTotals = { fighter: string; played: number; wins: number };
type Outcome = { kind: "recorded" } | { kind: "limited"; retryAfterS: number };

export class StarfallDO extends sqliteObject<Env>({
  schema: `
    CREATE TABLE matches (
      id INTEGER PRIMARY KEY,
      p1 TEXT NOT NULL,
      p2 TEXT NOT NULL,
      winner INTEGER,
      cpu INTEGER NOT NULL,
      stage TEXT NOT NULL,
      seconds INTEGER NOT NULL,
      played_at INTEGER NOT NULL
    );
    CREATE TABLE fighter_totals (
      fighter TEXT PRIMARY KEY,
      played INTEGER NOT NULL,
      wins INTEGER NOT NULL
    );
    CREATE TABLE recorders (
      user_id TEXT PRIMARY KEY,
      window_started_at INTEGER NOT NULL,
      matches INTEGER NOT NULL
    );
    CREATE INDEX idx_recorders_window ON recorders (window_started_at);
  `,
}) {
  #assertSingleton() {
    if (!this.ctx.id.equals(this.env.STARFALL.idFromName("singleton"))) {
      throw new Error("Not the Starfall Brawl stats object.");
    }
  }

  record(user: string, match: Match, now = Date.now()): Outcome {
    this.#assertSingleton();
    return this.db.transaction(() => {
      this.db.query("DELETE FROM recorders WHERE window_started_at <= ?", now - LIMITS.windowMs);
      const allowed = this.db.query(
        `INSERT INTO recorders (user_id, window_started_at, matches) VALUES (?, ?, 1)
         ON CONFLICT (user_id) DO UPDATE SET matches = matches + 1 WHERE matches < ? RETURNING matches`,
        user, now, LIMITS.matchesPerWindow,
      ).toArray().length > 0;
      if (!allowed) {
        const { window_started_at } = this.db.query<{ window_started_at: number }>(
          "SELECT window_started_at FROM recorders WHERE user_id = ?", user,
        ).one();
        return { kind: "limited", retryAfterS: Math.ceil((window_started_at + LIMITS.windowMs - now) / 1000) };
      }

      const { id } = this.db.query<{ id: number }>(
        `INSERT INTO matches (p1, p2, winner, cpu, stage, seconds, played_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        ...match.fighters, match.winner, match.cpu, match.stage, match.seconds, now,
      ).one();
      this.db.query("DELETE FROM matches WHERE id <= ?", id - LIMITS.storedMatches);
      match.fighters.forEach((name, side) => {
        this.db.query(
          `INSERT INTO fighter_totals (fighter, played, wins) VALUES (?, 1, ?)
           ON CONFLICT (fighter) DO UPDATE SET played = played + 1, wins = wins + excluded.wins`,
          name, match.winner === side ? 1 : 0,
        );
      });
      return { kind: "recorded" };
    });
  }

  stats() {
    this.#assertSingleton();
    const totals = new Map(this.db.query<FighterTotals>("SELECT fighter, played, wins FROM fighter_totals")
      .toArray().map((row) => [row.fighter, row]));
    const fighters = fighterIds.map((id) => ({
      id, played: totals.get(id)?.played ?? 0, wins: totals.get(id)?.wins ?? 0,
    }));
    // Every match adds one appearance for each side.
    const { matches } = this.db.query<{ matches: number }>(
      "SELECT COALESCE(SUM(played), 0) / 2 AS matches FROM fighter_totals",
    ).one();
    const recent = this.db.query<MatchRow>(
      `SELECT p1, p2, winner, cpu, stage, seconds, played_at FROM matches ORDER BY id DESC LIMIT ?`,
      LIMITS.recentMatches,
    ).toArray().map(({ p1, p2, played_at, ...match }) => ({
      fighters: [p1, p2], ...match, played_at: new Date(played_at).toISOString(),
    }));
    return { matches, fighters, recent };
  }
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

/** The signed-in player the edge vouches for: a user ID together with a signed-in role. */
function verifiedPlayer(headers: Headers) {
  const id = userId(headers.get("X-Commons-App-User"));
  const role = roleSchema.safeParse(headers.get("X-Commons-App-Role"));
  return id && role.success ? { id, role: role.data } : null;
}

async function readBody(request: Request) {
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > LIMITS.bodyBytes) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function recordMatch(request: Request, env: Env) {
  const player = verifiedPlayer(request.headers);
  if (!player) return json({ detail: "Sign in to record matches." }, 401);
  // A page left open while another tab changed accounts must not record for the new one.
  const expected = request.headers.get("X-Starfall-Account");
  if (expected !== null && expected !== player.id) return json({ detail: "Your account changed." }, 409);
  const text = await readBody(request);
  if (text === null) return json({ detail: "Match is too large." }, 413);
  const match = matchSchema.safeParse(parseJson(text));
  if (!match.success) return json({ detail: "Invalid match." }, 400);
  const outcome = await singleton(env.STARFALL).record(player.id, match.data);
  if (outcome.kind === "limited") {
    return json({ detail: "Too many matches. Try again later." }, 429, { "Retry-After": String(outcome.retryAfterS) });
  }
  return json({ recorded: true }, 201);
}

export default publicRoutes<Env>({
  "/health": { GET: () => json({ ok: true, app: "starfall-brawl" }) },
  "/api/starfall/health": {
    GET: (request) => {
      const player = verifiedPlayer(request.headers);
      return json({ status: "ok", user_id: player?.id ?? null, role: player?.role ?? "public" });
    },
  },
  "/api/starfall/stats": { GET: async (_, env) => json(await singleton(env.STARFALL).stats()) },
  "/api/starfall/matches": { POST: recordMatch },
}, { rejectUnknownApi: true });
