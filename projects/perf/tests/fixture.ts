// The real Worker and the real object, with a clock and limits that a test can set.
import RealPerfDO, { LIMITS, type Limits } from "../src/perf-do";
import type { PagerEnv } from "../src/pager";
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
    Object.assign(this, { posts: [], wakes: [] });
    this.setPager({});
  }

  private posts: { url: string; body: Record<string, string | number | string[]> }[] = [];
  private postsFail = false;
  private wakes: number[] = [];

  protected wake(at: number) { this.wakes.push(at); }

  protected async post(url: string, body: object) {
    this.posts.push({ url, body: { ...body } });
    return !this.postsFail;
  }

  /** What was sent and when it wants to wake, since the last look. */
  async ring() {
    await this.alarm();
    const seen = { posts: this.posts, wake: this.wakes.at(-1) ?? null };
    Object.assign(this, { posts: [], wakes: [] });
    return seen;
  }

  setPager(env: PagerEnv, postsFail = false) {
    this.env = env;
    this.postsFail = postsFail;
  }

  /** What is left after Cloudflare puts the object to sleep and wakes it. */
  forget() { Object.assign(this, { counts: null, buckets: new Map(), unsaved: null }); }

  sql(statement: string, ...bindings: SqlStorageValue[]) { return this.db.query(statement, ...bindings).toArray(); }

  sockets() { return this.ctx.getWebSockets().map(({ readyState }) => readyState); }

  crash() { this.ctx.abort("test"); }
}
