import { FeedUnavailableError, parseFeedResponse } from "../src/feed";
import { CACHE_TTL_MS, DEFAULT_GYM_ID, PRUNE_BATCH_LIMIT, createVitalAppDO } from "../src/vital-do";
import { createVitalWorker } from "../src/worker";

let count: number | null = 191;
let calls = 0;

export class VitalAppDO extends createVitalAppDO(async () => {
  calls += 1;
  await scheduler.wait(35);
  if (count === null) throw new FeedUnavailableError();
  return parseFeedResponse(new Response(`${count}\n`));
}) {
  configure(value: number | null) {
    count = value;
    calls = 0;
    this.ctx.storage.sql.exec("DELETE FROM live_cache; DELETE FROM samples;");
  }

  inspect() {
    const { sql } = this.ctx.storage;
    return {
      calls,
      cache: sql.exec<{ fetched_at: string; retry_after: string }>("SELECT * FROM live_cache").toArray(),
      samples: sql.exec("SELECT * FROM samples ORDER BY recorded_at").toArray(),
    };
  }

  expire(cache: "success" | "failure") {
    const sql = this.ctx.storage.sql;
    if (cache === "success") {
      const expired = new Date(Date.now() - CACHE_TTL_MS).toISOString();
      sql.exec("UPDATE live_cache SET fetched_at = ? WHERE gym_id = ?", expired, DEFAULT_GYM_ID);
    } else {
      sql.exec("UPDATE live_cache SET retry_after = ? WHERE gym_id = ?", new Date().toISOString(), DEFAULT_GYM_ID);
    }
  }

  addOldSamples() {
    const { sql } = this.ctx.storage;
    this.ctx.storage.transactionSync(() => {
      for (let i = 0; i < PRUNE_BATCH_LIMIT + 10; i += 1) {
        sql.exec("INSERT INTO samples VALUES (?, ?, ?)", DEFAULT_GYM_ID, new Date(i * 1000).toISOString(), i);
      }
      sql.exec("INSERT INTO samples VALUES (?, ?, ?)", "other", new Date(0).toISOString(), 0);
    });
  }
}

export default createVitalWorker();
