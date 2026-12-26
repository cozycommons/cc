// The real Worker and the real object, with a clock and limits that a test can set.
import RealPerfDO, { LIMITS, type Limits } from "../src/perf-do";
import worker, { PerfIngest } from "../src/worker";

export { PerfIngest };
export default worker;

export class PerfDO extends RealPerfDO {
  private clock: number | null = null;

  protected now() { return this.clock ?? Date.now(); }

  setClock(at: number | null) { this.clock = at; }

  setLimits(limits: Partial<Limits>) { this.limits = { ...LIMITS, ...limits }; }

  /** Everything gone, as in a new object. The counts and buckets held in memory go with it. */
  clear() {
    for (const { name } of this.db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").toArray()) {
      this.db.query(`DELETE FROM ${name}`);
    }
    this.db.query("DELETE FROM sqlite_sequence");
    this.forget();
    this.limits = LIMITS;
  }

  /** What is left after Cloudflare puts the object to sleep and wakes it. */
  forget() { Object.assign(this, { counts: null, buckets: new Map(), unsaved: null }); }

  sql(statement: string, ...bindings: SqlStorageValue[]) { return this.db.query(statement, ...bindings).toArray(); }

  sockets() { return this.ctx.getWebSockets().map(({ readyState }) => readyState); }

  crash() { this.ctx.abort("test"); }
}
