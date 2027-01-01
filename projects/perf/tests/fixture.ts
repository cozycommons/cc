// The real Worker and the real object, with a clock and limits that a test can set.
import { createHmac } from "node:crypto";
import RealPerfDO, { LIMITS, type Limits } from "../src/perf-do";
import { NTFY_URL, RELAY_URL, type PagerEnv } from "../src/pager";
import worker, { PerfIngest } from "../src/worker";

export { PerfIngest };
export default worker;

type Failure = number | "timeout" | "network" | "invalid_receipt";
type Failures = { ntfy?: Failure; relay?: Failure };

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
  private postsFail: Failures = {};
  private wakes: number[] = [];

  private realAlarm = false;

  protected async wake(at: number) {
    this.wakes.push(at);
    if (this.realAlarm) await super.wake(at);
  }

  /** From here the object wakes itself, as it does when deployed. */
  async setRealAlarm(on: boolean) {
    this.realAlarm = on;
    if (!on) await this.ctx.storage.deleteAlarm();
  }

  lastWake() { return this.wakes.at(-1) ?? null; }

  sent() { return this.posts.length; }

  protected async sendPost(url: string, init: RequestInit) {
    const body = JSON.parse(String(init.body));
    this.posts.push({ url, body });
    const direct = url === NTFY_URL;
    const headers = new Headers(init.headers);
    if (url === RELAY_URL) {
      const expected = createHmac("sha256", this.env.PAGER_RELAY_KEY?.trim() ?? "").update(String(init.body)).digest("hex");
      if (headers.get("X-Cozy-Page") !== expected || headers.has("Authorization")) return new Response(null, { status: 403 });
    }
    const failure = direct ? this.postsFail.ntfy : url === RELAY_URL ? this.postsFail.relay : undefined;
    if (failure === "network") throw new Error("private network details");
    if (failure === "timeout") throw new DOMException("private timeout", "TimeoutError");
    if (typeof failure === "number") return new Response("private error", { status: failure });
    if (!direct) return new Response(null, { status: 204 });
    return Response.json({ event: "message", topic: failure === "invalid_receipt" ? "wrong" : body.topic });
  }

  /** What was sent and when it wants to wake, since the last look. */
  async ring() {
    await this.alarm();
    const seen = { posts: this.posts, wake: this.wakes.at(-1) ?? null };
    Object.assign(this, { posts: [], wakes: [] });
    return seen;
  }

  setPager(env: PagerEnv, postsFail: Failures = {}) {
    this.env = env;
    this.postsFail = postsFail;
  }

  /** What is left after Cloudflare puts the object to sleep and wakes it. */
  forget() { Object.assign(this, { counts: null, buckets: new Map(), unsaved: null }); }

  sql(statement: string, ...bindings: SqlStorageValue[]) { return this.db.query(statement, ...bindings).toArray(); }

  sockets() { return this.ctx.getWebSockets().map(({ readyState }) => readyState); }

  crash() { this.ctx.abort("test"); }
}
