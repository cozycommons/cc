import {
  BUILD, ISSUE_ID, SEVERITIES, dayStart, parseJson, readBody, readLoadEvent, readServerEvent,
  type LoadEvent, type PerfService, type ServerEvent, type Severity,
} from "../../../../projects/perf/src/contract";
import { playerOf, sameText, signedBatch, subjectOf } from "./auth";

export interface Env {
  PERF_APP: PerfService;
  ALLOWED_ORIGINS: string;
  BEACONS?: RateLimit;
  PERF_TICKET_SECRET?: string;
  PERF_INGEST_SECRET?: string;
  PERF_CLI_READ_KEY?: string;
  PERF_PAGER_ADMIN_KEY?: string;
}

const MOST_BEACON_BYTES = 4096;
const MOST_BATCH_BYTES = 256 * 1024;
const MOST_BATCH_EVENTS = 500;
const SHORTEST_SECRET = 32;
const DAY = 24 * 60 * 60 * 1000;
const EVENT_DAYS = 14;
const HEADERS = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

type Headers = Record<string, string>;
const json = (body: unknown, status = 200, headers: Headers = {}) => Response.json(body, { status, headers: { ...HEADERS, ...headers } });
const refuse = (status: number, detail: string, headers: Headers = {}) => json({ detail }, status, headers);
/** A secret that is missing or too short is no secret, so its routes stay shut. */
const usable = (secret: string | undefined) => (secret && secret.length >= SHORTEST_SECRET ? secret : null);
const record = (value: unknown): Record<string, unknown> | null => (
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);

function readEvents<Event>(list: unknown, read: (value: unknown) => Event | null) {
  if (!Array.isArray(list) || list.length > MOST_BATCH_EVENTS) return null;
  const events = list.map(read).filter((event) => event !== null);
  return { events, invalid: list.length - events.length };
}

async function beacon(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  if (!origin || !env.ALLOWED_ORIGINS.split(",").some((each) => each.trim() === origin)) return refuse(403, "Origin not allowed", { Vary: "Origin" });
  // Without these the page cannot read the answer, and would keep and resend its events for good.
  const cors = { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
  const secret = usable(env.PERF_TICKET_SECRET);
  if (!secret) return refuse(503, "Not set up", { ...cors, "Retry-After": "3600" });
  try {
    const address = await subjectOf(request.headers.get("CF-Connecting-IP") ?? "", secret, Date.now());
    if (env.BEACONS && !(await env.BEACONS.limit({ key: address })).success) return refuse(429, "Too many requests", { ...cors, "Retry-After": "60" });
    const raw = await readBody(request, MOST_BEACON_BYTES);
    if (!raw) return refuse(413, "Too large", cors);
    const body = record(parseJson(raw));
    if (!body) return refuse(400, "Not JSON", cors);
    const found = body.v === 1 ? readEvents<LoadEvent>(body.events, readLoadEvent) : null;
    if (!found?.events.length) return refuse(422, "No valid events", cors);
    // A bad or old ticket is the same as none: the load is still worth counting, but it is nobody's word.
    const player = await playerOf(body.ticket, secret, Date.now());
    const { accepted, dropped, retryAfter } = await env.PERF_APP.ingest({ source: "browser", verified: player !== null, subject: player ?? address, ...found });
    if (retryAfter !== null) return refuse(429, "Too many events", { ...cors, "Retry-After": String(retryAfter) });
    return json({ accepted, dropped }, 200, cors);
  } catch (error) {
    return failed(error, cors);
  }
}

async function batch(request: Request, env: Env) {
  const secret = usable(env.PERF_INGEST_SECRET);
  if (!secret) return refuse(503, "Not set up", { "Retry-After": "3600" });
  const signature = /^v1=([0-9a-f]{64})$/.exec(request.headers.get("X-Cozy-Perf-Signature") ?? "")?.[1];
  if (!signature) return refuse(401, "Signature required");
  const raw = await readBody(request, MOST_BATCH_BYTES);
  if (!raw) return refuse(413, "Too large");
  if (!await signedBatch(raw, signature, secret)) return refuse(401, "Signature required");
  const body = record(parseJson(raw));
  if (!body) return refuse(400, "Not JSON");
  const { v, source, dropped: lost = 0, build = null } = body;
  const found = v === 1 && source === "api" ? readEvents<ServerEvent>(body.events, readServerEvent) : null;
  const known = build === null || (typeof build === "string" && BUILD.test(build));
  if (!found || !known || typeof lost !== "number" || !Number.isSafeInteger(lost) || lost < 0) return refuse(422, "Not a batch");
  if (!found.events.length && !lost) return refuse(422, "No valid events");
  const { accepted, dropped } = await env.PERF_APP.ingest({ source: "api", build: build as string | null, lost, ...found });
  return json({ accepted, dropped });
}

function numberIn(query: URLSearchParams, name: string, normal: number, most: number) {
  const raw = query.get(name);
  if (raw === null) return normal;
  return /^[1-9]\d{0,3}$/.test(raw) && Number(raw) <= most ? Number(raw) : null;
}

async function archive(env: Env, day: string) {
  const start = dayStart(day);
  if (start === null) return refuse(422, "day must be a date such as 2026-12-20");
  const now = Date.now();
  if (start + DAY > now) return refuse(422, "That day is not over in UTC");
  if (start < now - EVENT_DAYS * DAY) return refuse(410, "Events of that day are gone, at least in part");
  const rows = await env.PERF_APP.archiveCount(day);
  let after: number | null = 0;
  const text = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const page = after === null ? null : await env.PERF_APP.archivePage(day, after);
      if (page?.lines) controller.enqueue(text.encode(page.lines));
      after = page?.next ?? null;
      if (after === null) controller.close();
    },
  });
  // With the count, a reader can tell a whole day from one that was cut off.
  return new Response(stream, { headers: { ...HEADERS, "Content-Type": "application/x-ndjson", "X-Cozy-Perf-Count": String(rows) } });
}

async function authorize(request: Request, secret: string | undefined) {
  const key = usable(secret);
  if (!key) return refuse(503, "Not set up");
  const token = /^Bearer ([\x21-\x7e]{1,512})$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token || !await sameText(token, key)) return refuse(401, "Authentication required", { "WWW-Authenticate": "Bearer" });

  return null;
}

async function testPager(request: Request, env: Env) {
  if (request.method !== "POST") return refuse(405, "Method not allowed", { Allow: "POST" });
  const denied = await authorize(request, env.PERF_PAGER_ADMIN_KEY);
  if (denied) return denied;
  const raw = await readBody(request, 256);
  if (!raw) return refuse(413, "Too large");
  if (raw.length && request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return refuse(415, "Send application/json");
  }
  const body = raw.length ? record(parseJson(raw)) : {};
  if (!body || Object.keys(body).some(key => key !== "via")) return refuse(422, "Expected a pager test request");
  const { via = "auto" } = body;
  if (via !== "auto" && via !== "relay") return refuse(422, "Choose auto or relay");
  return json(await env.PERF_APP.testPager(via));
}

async function read(request: Request, env: Env, url: URL) {
  if (request.method !== "GET") return refuse(405, "Method not allowed", { Allow: "GET" });
  const denied = await authorize(request, env.PERF_CLI_READ_KEY);
  if (denied) return denied;
  const { PERF_APP: perf } = env;
  const { searchParams: query } = url;
  const [name, id, action] = url.pathname.slice("/v1/".length).split("/");
  const limit = numberIn(query, "limit", 20, 100);
  if (limit === null) return refuse(422, "limit must be from 1 to 100");
  if (name === "inbox") {
    const days = numberIn(query, "days", 30, 90);
    const severity = query.get("severity");
    if (days === null) return refuse(422, "days must be from 1 to 90");
    if (severity !== null && !SEVERITIES.some((each) => each === severity)) return refuse(422, "Unknown severity");
    // Issues have no owner yet. Saying so is better than a list that looks filtered.
    if (query.has("mine")) return refuse(400, "This inbox has no owners, so mine cannot be used");
    return json(await perf.inbox({ severity: severity as Severity | null, days, limit }));
  }
  if (name === "pager") return json(await perf.pager());
  if (name === "events") return json(await perf.events(limit));
  if (name === "archive") return archive(env, query.get("day") ?? "");
  if (name === "code") {
    const found = id.length <= 32 ? await perf.code(id) : null;
    return found ? json(found) : refuse(422, "Not a photo code");
  }
  if (!ISSUE_ID.test(id)) return refuse(404, "Not found");
  const build = query.get("build") ?? "";
  if (action && !BUILD.test(build)) return refuse(422, "build must be a commit");
  const found = action ? await perf.verify(id, build) : await perf.issue(id);
  return found ? json(found) : refuse(404, "Not found");
}

const READS = /^\/v1\/(?:inbox|events|pager|archive\/export|code\/[\w-]+|issues\/[\w-]+(?:\/verify)?)$/;

function failed(error: unknown, headers: Headers = {}) {
  // The message can hold what someone sent, so only the kind of error is written down.
  console.error("Perf request failed", error instanceof Error ? error.name : "unknown");
  return refuse(503, "Try again later", { ...headers, "Retry-After": "60" });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/v1/health") {
        return request.method === "GET" ? json({ ok: true, app: "perf-ingest" }) : refuse(405, "Method not allowed", { Allow: "GET" });
      }
      if (url.pathname === "/v1/pager/test") return await testPager(request, env);
      if (url.pathname === "/v1/events" && request.method === "POST") {
        const type = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
        if (type === "text/plain") return await beacon(request, env);
        return type === "application/json" ? await batch(request, env) : refuse(415, "Send text/plain or application/json");
      }
      return READS.test(url.pathname) ? await read(request, env, url) : refuse(404, "Not found");
    } catch (error) {
      return failed(error);
    }
  },
} satisfies ExportedHandler<Env>;
