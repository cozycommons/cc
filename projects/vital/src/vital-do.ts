import { DurableObject } from "cloudflare:workers";
import { FEED_UNAVAILABLE_DETAIL, fetchLiveCount, formatNewYorkTimestamp, typicalForDate } from "./feed";
import week from "./week.json";

export const DEFAULT_GYM_ID = "brooklyn";
export const CACHE_TTL_MS = 60_000;
export const ERROR_COOLDOWN_MS = 30_000;
export const SAMPLE_RETENTION_DAYS = 365;
export const PRUNE_BATCH_LIMIT = 500;

type LiveCache = {
  people: number | null;
  fetched_at: string | null;
  retry_after: string | null;
};

function unavailable() {
  return Response.json({ detail: FEED_UNAVAILABLE_DETAIL }, { status: 503 });
}

function headcount(people: number, date: Date) {
  return { people, at: formatNewYorkTimestamp(date), typical: typicalForDate(week, date) };
}

export function createVitalAppDO(fetchCount: (env: Cloudflare.Env) => Promise<number> = () => fetchLiveCount()) {
  return class VitalAppDO extends DurableObject {
    private inFlight: Promise<ReturnType<typeof headcount> | null> | undefined;

    constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
      super(ctx, env);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS live_cache (
          gym_id TEXT PRIMARY KEY, people INTEGER, fetched_at TEXT, retry_after TEXT
        );
        CREATE TABLE IF NOT EXISTS samples (
          gym_id TEXT NOT NULL, recorded_at TEXT NOT NULL, people INTEGER NOT NULL,
          PRIMARY KEY (gym_id, recorded_at)
        );
      `);
    }

    async fetch() {
      const cache = this.ctx.storage.sql.exec<LiveCache>(
        "SELECT people, fetched_at, retry_after FROM live_cache WHERE gym_id = ?", DEFAULT_GYM_ID,
      ).toArray()[0];
      const now = Date.now();
      if (cache && cache.people !== null && cache.fetched_at) {
        const fetched = new Date(cache.fetched_at);
        const age = now - fetched.getTime();
        if (age >= 0 && age < CACHE_TTL_MS) return Response.json(headcount(cache.people, fetched));
      }
      if (cache?.retry_after && now < Date.parse(cache.retry_after)) return unavailable();

      this.inFlight ??= this.refresh().finally(() => { this.inFlight = undefined; });
      const result = await this.inFlight;
      return result ? Response.json(result) : unavailable();
    }

    private async refresh() {
      const { sql } = this.ctx.storage;
      let people;
      try {
        people = await fetchCount(this.env);
      } catch {
        sql.exec(`
          INSERT INTO live_cache (gym_id, retry_after) VALUES (?, ?)
          ON CONFLICT (gym_id) DO UPDATE SET people = NULL, fetched_at = NULL, retry_after = excluded.retry_after
        `, DEFAULT_GYM_ID, new Date(Date.now() + ERROR_COOLDOWN_MS).toISOString());
        return null;
      }

      const fetchedDate = new Date();
      const fetchedAt = fetchedDate.toISOString();
      const cutoff = new Date(fetchedDate.getTime() - SAMPLE_RETENTION_DAYS * 86_400_000).toISOString();
      this.ctx.storage.transactionSync(() => {
        sql.exec(`
          INSERT INTO live_cache (gym_id, people, fetched_at) VALUES (?, ?, ?)
          ON CONFLICT (gym_id) DO UPDATE SET people = excluded.people, fetched_at = excluded.fetched_at, retry_after = NULL
        `, DEFAULT_GYM_ID, people, fetchedAt);
        sql.exec("INSERT OR REPLACE INTO samples (gym_id, recorded_at, people) VALUES (?, ?, ?)",
          DEFAULT_GYM_ID, fetchedAt, people);
        sql.exec(`
          DELETE FROM samples WHERE gym_id = ? AND recorded_at IN (
            SELECT recorded_at FROM samples WHERE gym_id = ? AND recorded_at < ? ORDER BY recorded_at ASC LIMIT ?
          )
        `, DEFAULT_GYM_ID, DEFAULT_GYM_ID, cutoff, PRUNE_BATCH_LIMIT);
      });
      return headcount(people, fetchedDate);
    }
  };
}

export default createVitalAppDO();
