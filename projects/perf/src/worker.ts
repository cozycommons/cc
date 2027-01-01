import { WorkerEntrypoint } from "cloudflare:workers";
import { singleton, userId } from "@cozy/app/http";
import {
  BUILD, ISSUE_STATUSES, parseJson, readBody, type Batch, type IssueStatus, type PagerVia, type PerfService, type Severity,
} from "./contract";
import PerfDO from "./perf-do";

export { PerfDO };

export interface Env {
  ASSETS: Fetcher;
  PERF: DurableObjectNamespace<PerfDO>;
}

const HEADERS = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const ROLES = new Set(["member", "contributor", "owner"]);
const EDITORS = new Set(["contributor", "owner"]);
const MOST_STATUS_BYTES = 1024;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { ...HEADERS, ...headers } });
const missing = () => json({ detail: "Not found" }, 404);
const isStatus = (value: unknown): value is IssueStatus => ISSUE_STATUSES.some((status) => status === value);

/** Only `cc-perf-ingest` has a binding to this entrypoint. The app edge is bound to the default one below. */
export class PerfIngest extends WorkerEntrypoint<Env> implements PerfService {
  private get perf() { return singleton(this.env.PERF); }

  async ingest(batch: Batch) { return this.perf.ingest(batch); }
  async inbox(filter: { severity: Severity | null; days: number; limit: number }) { return this.perf.inbox(filter); }
  async issue(id: string) { return this.perf.issue(id); }
  async verify(id: string, build: string) { return this.perf.verify(id, build); }
  async code(code: string) { return this.perf.code(code); }
  async pager() { return this.perf.pager(); }
  async testPager(via: PagerVia) { return this.perf.testPager(via); }
  async events(limit: number) { return this.perf.events(limit); }
  async archiveCount(day: string) { return this.perf.archiveCount(day); }
  async archivePage(day: string, after: number) { return this.perf.archivePage(day, after); }
}

async function setStatus(request: Request, env: Env, id: string) {
  if (request.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json") return json({ detail: "Send JSON" }, 415);
  const raw = await readBody(request, MOST_STATUS_BYTES);
  if (!raw) return json({ detail: "Too large" }, 413);
  const body = parseJson(raw);
  if (typeof body !== "object" || body === null || !("status" in body) || !isStatus(body.status)) return json({ detail: "Unknown status" }, 422);
  const sha = "sha" in body ? body.sha : null;
  if (sha !== null && !(typeof sha === "string" && BUILD.test(sha))) return json({ detail: "sha must be a commit" }, 422);
  const saved = await singleton(env.PERF).setStatus(id, body.status, sha);
  if (saved === "busy") return json({ detail: "Today's writes are used up" }, 503, { "Retry-After": "3600" });
  return saved ? json(saved) : missing();
}

async function api(request: Request, env: Env, url: URL) {
  const user = userId(request.headers.get("X-Commons-App-User"));
  const role = request.headers.get("X-Commons-App-Role") ?? "";
  if (!user || !ROLES.has(role)) return json({ detail: "Authentication required" }, 401);
  const perf = singleton(env.PERF);
  const [name, id, action, ...rest] = url.pathname.slice("/api/perf/".length).split("/");
  if (rest.length || !url.pathname.startsWith("/api/perf/")) return missing();

  if (name === "issues" && id && action === "status") {
    if (request.method !== "POST") return json({ detail: "Method not allowed" }, 405, { Allow: "POST" });
    return EDITORS.has(role) ? setStatus(request, env, id) : json({ detail: "Only a contributor can change an issue" }, 403);
  }
  const known = action === undefined && (id === undefined ? ["health", "snapshot", "inbox", "events", "tail"] : ["issues", "code"]).includes(name);
  if (!known) return missing();
  if (request.method !== "GET") return json({ detail: "Method not allowed" }, 405, { Allow: "GET" });

  switch (name) {
    case "health": return json({ status: "ok", user_id: user, role });
    case "snapshot": {
      const { etag, body } = await perf.snapshot();
      const asked = (request.headers.get("If-None-Match") ?? "").split(",").map((tag) => tag.trim().replace(/^W\//, ""));
      if (asked.includes(etag) || asked.includes("*")) return new Response(null, { status: 304, headers: { ...HEADERS, ETag: etag } });
      return new Response(body, { headers: { ...HEADERS, "Content-Type": "application/json", ETag: etag } });
    }
    case "inbox": return json(await perf.inbox({ severity: null, days: 90, limit: 100 }));
    case "events": return json(await perf.events(100));
    case "tail": return perf.fetch(request);
    case "issues": {
      const issue = await perf.issue(id);
      return issue ? json(issue) : missing();
    }
    default: {
      const found = await perf.code(id);
      return found ? json(found) : json({ detail: "Not a photo code" }, 422);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ ok: true, app: "perf" });
    // There is nothing to migrate in, so these have no code behind them and no token opens them.
    if (url.pathname === "/_admin" || url.pathname.startsWith("/_admin/")) return missing();
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      return await api(request, env, url);
    } catch (error) {
      console.error("Perf request failed", error instanceof Error ? error.name : "unknown");
      return json({ detail: "The request failed" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
