import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare, type ReplaceWorkersTypes } from "miniflare";
import ts from "typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { PerfDO } from "../../../../projects/perf/tests/fixture";
import { BASE, CODE, NEW, TRACE, bundle, perfWorker, trace } from "../../../../projects/perf/tests/runtime";
import { playerOf, sameText, subjectOf } from "../src/auth";
import worker, { type Env } from "../src/index";
import vectors from "./vectors.json";

const file = (relative: string) => join(import.meta.dirname, relative);
const ORIGIN = "https://cozycommons.dev";
const TICKET_SECRET = vectors.ticket_secret;
const INGEST_SECRET = vectors.ingest_secret;
const READ_KEY = "test-only-read-key-0123456789abcdef-0123";
const SECRETS = { PERF_TICKET_SECRET: TICKET_SECRET, PERF_INGEST_SECRET: INGEST_SECRET, PERF_CLI_READ_KEY: READ_KEY };
const DAY = 86_400_000;
type Perf = ReturnType<ReplaceWorkersTypes<DurableObjectNamespace<PerfDO>>["getByName"]>;
let runtime: Miniflare;
let perf: Perf;

beforeAll(async () => {
  const manifest = await bundle(file("../src/index.ts"));
  const app = { type: "worker" as const, worker: "perf", exportName: "PerfIngest" };
  const text = (value: string) => ({ type: "text" as const, value });
  const ingest = (name: string, secrets: Record<string, string>, limit = 100_000) => ({
    config: {
      ...BASE, name, manifest,
      env: {
        PERF_APP: app, ALLOWED_ORIGINS: text(`${ORIGIN}, https://other.example`),
        BEACONS: { type: "rate-limit" as const, namespace: name, simple: { limit, period: 60 as const } },
        ...Object.fromEntries(Object.entries(secrets).map(([key, value]) => [key, text(value)])),
      },
    },
  });
  const names = ["cc-perf-ingest", "unset", "limited", "weak"];
  // Miniflare turns away a foreign Origin sent from outside, so this puts it on within the runtime.
  const door = `export default { fetch(request, env) {
    const headers = new Headers(request.headers);
    const [target, origin] = ["X-Test-Worker", "X-Test-Origin"].map((name) => { const value = headers.get(name); headers.delete(name); return value; });
    if (origin !== null) headers.set("Origin", JSON.parse(origin));
    return env[target].fetch(new Request(request, { headers }));
  } }`;
  runtime = new Miniflare({
    cf: false,
    workers: [
      { config: {
        ...BASE, name: "door", manifest: { mainModule: "door.js", modules: { "door.js": { type: "esm", contents: door } } },
        env: Object.fromEntries(names.map((name) => [name, { type: "worker" as const, worker: name }])),
      } },
      ingest("cc-perf-ingest", SECRETS), ingest("unset", {}), ingest("limited", SECRETS, 2),
      ingest("weak", { PERF_TICKET_SECRET: "short", PERF_INGEST_SECRET: "short", PERF_CLI_READ_KEY: "short" }), await perfWorker(),
    ],
  });
  await runtime.ready;
  const { PERF } = await runtime.getBindings<{ PERF: ReplaceWorkersTypes<DurableObjectNamespace<PerfDO>> }>("perf");
  perf = PERF.getByName("singleton");
}, 30_000);
afterAll(async () => { await runtime?.dispose(); });
beforeEach(async () => {
  await perf.clear();
  await perf.setClock(null);
});

const load = (extra: object = {}) => ({
  v: 1, id: "0123456789abcdef", at: Date.now(), trace: trace(), stage: "ready", status: "ready", outcome: "painted", app: "commons", surface: "kids", game: "bath-time",
  cache: "miss", ready_ms: 800, first_frame_ms: 900, ...extra,
});
const stuck = (extra: object = {}) => load({ stage: "download", status: "stuck", outcome: "stuck", error_class: "stalled", ready_ms: undefined, first_frame_ms: undefined, ...extra });
const failure = (extra: object = {}) => ({ v: 1, at: Date.now(), event: "server_error", route: "/arcade/package", method: "GET", status: 500, duration_ms: 12, project: "arcade", ...extra });
const encode = (value: string) => Buffer.from(value).toString("base64url");
function ticket({ player = "0123456789abcdef", expires = Math.floor(Date.now() / 1000) + 3600, secret = TICKET_SECRET, payload = encode(JSON.stringify({ u: player, e: expires })) }: { player?: unknown; expires?: unknown; secret?: string; payload?: string } = {}) {
  return `pt1.${payload}.${createHmac("sha256", secret).update(`pt1.${payload}`).digest("base64url")}`;
}

let address = 0;
type Init = { method?: string; headers?: Record<string, string>; body?: string | Uint8Array | ReadableStream; duplex?: "half" };
function send(path: string, init: Init = {}, name = "cc-perf-ingest") {
  const { Origin: origin, ...headers } = init.headers ?? {};
  return runtime.dispatchFetch(`https://perf-ingest.test${path}`, {
    ...init, headers: { ...headers, "X-Test-Worker": name, ...(origin === undefined ? {} : { "X-Test-Origin": JSON.stringify(origin) }) },
  } as never);
}
/** Each one from its own address, so that only the tests about limits meet them. */
const beacon = (body: unknown, headers: Record<string, string> = {}, name?: string) => send("/v1/events", {
  method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
  headers: { Origin: ORIGIN, "Content-Type": "text/plain;charset=UTF-8", "CF-Connecting-IP": `192.0.2.${(address += 1) % 250}`, ...headers },
}, name);
const sign = (body: string, secret = INGEST_SECRET) => `v1=${createHmac("sha256", secret).update(body).digest("hex")}`;
const post = (body: unknown, headers: Record<string, string> = {}, name?: string) => {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return send("/v1/events", { method: "POST", body: raw, headers: { "Content-Type": "application/json", "X-Cozy-Perf-Signature": sign(raw), ...headers } }, name);
};
const batch = (events: object[], extra: object = {}) => ({ v: 1, source: "api", dropped: 0, events, ...extra });
const get = (path: string, headers: Record<string, string> = {}, name?: string) => send(path, { headers: { Authorization: `Bearer ${READ_KEY}`, ...headers } }, name);
const count = async (table = "events") => Number((await perf.sql(`SELECT COUNT(*) AS n FROM ${table}`))[0].n);
const senders = async (): Promise<unknown[]> => (await perf.sql("SELECT verified, player FROM events ORDER BY seq")).map(({ verified, player }) => [verified, player]);

describe("setup", () => {
  const { config, error } = ts.parseConfigFileTextToJson("wrangler.jsonc", readFileSync(file("../wrangler.jsonc"), "utf8"));

  test("the Worker is reached only by its own name, and reaches only the entrypoint made for it", () => {
    expect(error).toBeUndefined();
    expect(config).toMatchObject({
      workers_dev: false, preview_urls: false, routes: [{ pattern: "perf-ingest.cozycommons.dev", custom_domain: true }],
      services: [{ binding: "PERF_APP", service: "perf", entrypoint: "PerfIngest" }],
    });
    expect(Object.keys(config.vars)).toEqual(["ALLOWED_ORIGINS"]);
    const edge = readFileSync(file("../../edge/wrangler.jsonc"), "utf8");
    expect(edge).not.toMatch(/PerfIngest|cc-perf-ingest|perf-ingest\./);
  });

  test("health needs neither a secret nor the database", async () => {
    const response = await send("/v1/health", {}, "unset");
    expect([response.status, await response.json()]).toEqual([200, { ok: true, app: "perf-ingest" }]);
    const down = await worker.fetch(new Request("https://x.test/v1/health") as never, {} as Env);
    expect(down.status).toBe(200);
  });

  test("other paths and methods are not there", async () => {
    for (const path of ["/", "/v1", "/v1/", "/v2/events", "/v1/snapshot", "/v1/issues", "/v1/issues/PERF-1/status", "/v1/archive", "/_admin/export", "/api/perf/inbox", "/v1/code/a/b", "/v1/issues/%2e%2e"]) {
      expect([path, (await get(path)).status]).toEqual([path, 404]);
    }
    for (const method of ["PUT", "DELETE", "OPTIONS", "PATCH"]) expect((await send("/v1/events", { method })).status).toBe(405);
    for (const path of ["/v1/inbox", "/v1/health"]) expect((await send(path, { method: "POST", body: "x" })).status).toBe(405);
  });
});

describe("beacons from a browser", () => {
  test("a good ticket makes the player known, through to the database", async () => {
    const response = await beacon({ v: 1, ticket: ticket(), events: [stuck({ trace: TRACE, photo_code: CODE })] });
    expect([response.status, await response.json()]).toEqual([200, { accepted: 1, dropped: 0 }]);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(response.headers.get("Vary")).toBe("Origin");
    expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await senders()).toEqual([[1, "0123456789abcdef"]]);
    expect(await count("issues")).toBe(1);
  });

  test("a ticket of the Commons API works here", async () => {
    expect(await playerOf(vectors.ticket, TICKET_SECRET, vectors.minted_at * 1000)).toBe(vectors.pseudonym);
    expect(await playerOf(vectors.ticket, TICKET_SECRET, (vectors.minted_at + DAY / 1000) * 1000)).toBeNull();
    await beacon({ v: 1, ticket: vectors.ticket, events: [load()] });
    expect(await senders()).toEqual([[1, vectors.pseudonym]]);
  });

  test("any other ticket counts as none, and opens no issue", async () => {
    const good = ticket();
    const [, payload, signature] = good.split(".");
    const wrong: unknown[] = [
      undefined, null, "", 7, {}, [good], "pt1..", good.slice(0, -1), `${good}A`, `pt2.${payload}.${signature}`, `${good}\n`, "x".repeat(600),
      `pt1.${encode(JSON.stringify({ u: "fedcba9876543210", e: 4102444800 }))}.${signature}`, `pt1.${payload}.${"A".repeat(43)}`,
      ticket({ secret: INGEST_SECRET }), ticket({ expires: Math.floor(Date.now() / 1000) - 1 }), ticket({ expires: "4102444800" }), ticket({ expires: null }),
      ticket({ player: "0123456789ABCDEF" }), ticket({ player: "short" }), ticket({ player: 7 }), ticket({ payload: encode("null") }), ticket({ payload: encode("{") }), ticket({ payload: "A" }),
    ];
    for (const each of wrong) expect([each, (await beacon({ v: 1, ticket: each, events: [stuck()] })).status]).toEqual([each, 200]);
    const seen = await senders();
    expect(seen).toHaveLength(wrong.length);
    expect(seen.every((each) => String(each) === "0,")).toBe(true);
    expect(await count("issues")).toBe(0);
  });

  test("only pages of the site may send", async () => {
    for (const origin of ["", "null", "http://cozycommons.dev", "https://cozycommons.dev.evil.example", "https://evilcozycommons.dev", "https://cozycommons.dev/", "https://cozycommons.dev:444", "HTTPS://COZYCOMMONS.DEV", "*"]) {
      const response = await beacon({ v: 1, events: [load()] }, { Origin: origin });
      const body = await response.text();
      expect([origin, response.status, response.headers.get("Access-Control-Allow-Origin")]).toEqual([origin, 403, null]);
      expect(body).toBe('{"detail":"Origin not allowed"}');
    }
    const without = await send("/v1/events", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" });
    expect(without.status).toBe(403);
    expect((await beacon({ v: 1, events: [load()] }, { Origin: "https://other.example" })).headers.get("Access-Control-Allow-Origin")).toBe("https://other.example");
    expect(await count()).toBe(1);
  });

  test("4,096 bytes fit and one more does not, whatever the sender says", async () => {
    const pad = (size: number) => {
      const body = JSON.stringify({ v: 1, events: [load()], ticket: "" });
      return body.replace('"ticket":""', `"ticket":"${"x".repeat(size - body.length)}"`);
    };
    expect(pad(4096)).toHaveLength(4096);
    expect((await beacon(pad(4096))).status).toBe(200);
    const over = await beacon(pad(4097));
    expect([over.status, over.headers.get("Access-Control-Allow-Origin")]).toEqual([413, ORIGIN]);
    const chunks = [pad(4097).slice(0, 4000), pad(4097).slice(4000)];
    const stream = new ReadableStream({ pull(controller) { const next = chunks.shift(); if (next) controller.enqueue(new TextEncoder().encode(next)); else controller.close(); } });
    const env = { ...SECRETS, ALLOWED_ORIGINS: ORIGIN } as unknown as Env;
    const request = new Request("https://x.test/v1/events", { method: "POST", body: stream, duplex: "half", headers: { Origin: ORIGIN, "Content-Type": "text/plain" } } as RequestInit);
    expect((await worker.fetch(request as never, env)).status).toBe(413);
  });

  test("bad bodies are refused for good, so a page does not send them again", async () => {
    for (const [body, status] of [
      ["", 400], ["{", 400], ["[]", 400], ["null", 400], ['"x"', 400], [{}, 422], [{ v: 2, events: [load()] }, 422], [{ v: 1, events: [] }, 422], [{ v: 1, events: {} }, 422],
      [{ v: 1, events: [{ ...load(), email: "a@b.example" }] }, 422],
    ] as const) {
      const response = await beacon(body);
      expect([body, response.status, response.headers.get("Access-Control-Allow-Origin")]).toEqual([body, status, ORIGIN]);
    }
    expect(await count()).toBe(0);
  });

  test("one bad event does not take the good ones with it", async () => {
    expect(await (await beacon({ v: 1, events: [load(), { ...load(), stage: "dance" }] })).json()).toEqual({ accepted: 1, dropped: 1 });
    expect(JSON.parse(String((await perf.sql("SELECT dropped FROM daily_caps"))[0].dropped))).toEqual({ invalid: 1 });
  });

  test("nothing sent comes back in an answer", async () => {
    const mark = "<script>mark</script>";
    const answers = [
      await beacon(`{"v":1,"events":["${mark}"`), await beacon({ v: 1, events: [{ ...load(), game: mark }] }), await beacon({ v: 1, events: [load()] }, { Origin: `https://${encode(mark)}.example` }),
      await get(`/v1/inbox?severity=${encodeURIComponent(mark)}`), await get(`/v1/archive/export?day=${encodeURIComponent(mark)}`), await post(`["${mark}"]`), await get("/v1/inbox", { Authorization: "Bearer mark-mark-mark" }),
    ];
    for (const answer of answers) {
      expect(answer.status).toBeGreaterThanOrEqual(400);
      const said = JSON.stringify([await answer.text(), ...answer.headers]);
      expect(said).not.toMatch(/mark|PHNjcmlwd/);
      for (const secret of Object.values(SECRETS)) expect(said).not.toContain(secret);
    }
  });

  test("a sender over its limit is told when to come back", async () => {
    const headers = { "CF-Connecting-IP": "198.51.100.7" };
    expect(await (await beacon({ v: 1, events: Array.from({ length: 7 }, () => load()) }, headers)).json()).toEqual({ accepted: 5, dropped: 2 });
    const late = await beacon({ v: 1, events: [load()] }, headers);
    expect([late.status, late.headers.get("Access-Control-Allow-Origin")]).toEqual([429, ORIGIN]);
    expect(Number(late.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await beacon({ v: 1, events: [load()] }, { "CF-Connecting-IP": "198.51.100.8" })).status).toBe(200);
  });

  test("a flood from one address stops before the database", async () => {
    const headers = { "CF-Connecting-IP": "198.51.100.9" };
    const statuses = [];
    for (let n = 0; n < 4; n += 1) statuses.push((await beacon({ v: 1, ticket: ticket(), events: [load()] }, headers, "limited")).status);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThanOrEqual(1);
    expect(await count()).toBe(statuses.filter((status) => status === 200).length);
  });

  test("an address becomes a hash that changes each day, one for each home network", async () => {
    const at = Date.parse("2026-12-20T10:00:00Z");
    const hash = (ip: string, now = at) => subjectOf(ip, TICKET_SECRET, now);
    expect(await hash("192.0.2.1")).toMatch(/^[0-9a-f]{16}$/);
    expect(await hash("192.0.2.1")).not.toBe(await hash("192.0.2.2"));
    expect(await hash("192.0.2.1")).not.toBe(await hash("192.0.2.1", at + DAY));
    expect(await hash("2001:db8:1:2::1")).toBe(await hash("2001:0DB8:1:2:ffff:eeee:dddd:cccc"));
    expect(await hash("2001:db8:1:2::1")).not.toBe(await hash("2001:db8:1:3::1"));
    expect(await hash("2001:db8::1")).toBe(await hash("2001:db8:0:0:5::"));
    expect(await hash("::ffff:192.0.2.1")).not.toBe(await hash("::ffff:192.0.2.2"));
    await beacon({ v: 1, events: [stuck()] }, { "CF-Connecting-IP": "192.0.2.77" });
    const all = JSON.stringify([await perf.sql("SELECT * FROM events"), await perf.sql("SELECT * FROM incidents"), await perf.sql("SELECT * FROM rollups_hourly")]);
    expect(all).not.toContain("192.0.2.77");
    expect(all).not.toContain(await subjectOf("192.0.2.77", TICKET_SECRET, Date.now()));
  });
});

describe("batches from the API", () => {
  test("a signed one goes in, with what the API lost and its build", async () => {
    const base = Date.now();
    const response = await post(batch(Array.from({ length: 3 }, (_, n) => failure({ at: base - n * 10 })), { dropped: 4, build: NEW }));
    expect([response.status, await response.json()]).toEqual([200, { accepted: 3, dropped: 4 }]);
    expect(await perf.sql("SELECT kind, first_seen_sha FROM issues")).toEqual([{ kind: "server", first_seen_sha: NEW }]);
    expect(JSON.parse(String((await perf.sql("SELECT dropped FROM daily_caps"))[0].dropped))).toEqual({ lost_by_api: 4 });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(sign(vectors.body)).toBe(vectors.signature);
    expect((await post(vectors.body)).status).toBe(422);
  });

  test("a batch sent twice counts once", async () => {
    const same = batch([failure()]);
    expect((await (await post(same)).json())).toMatchObject({ accepted: 1 });
    expect((await (await post(same)).json())).toMatchObject({ accepted: 0 });
  });

  test("without the right signature over these very bytes nothing is read", async () => {
    const body = JSON.stringify(batch([failure()]));
    const good = sign(body);
    for (const signature of ["", "v1=", good.slice(3), good.toUpperCase(), `${good}0`, good.slice(0, -1), `v2=${good.slice(3)}`, `v1=${"0".repeat(64)}`, sign(body, TICKET_SECRET), sign(`${body} `), `${good}, ${good}`]) {
      expect([signature, (await post(body, { "X-Cozy-Perf-Signature": signature })).status]).toEqual([signature, 401]);
    }
    expect((await post(body.replace("500", "501"), { "X-Cozy-Perf-Signature": good })).status).toBe(401);
    const bare = await send("/v1/events", { method: "POST", body, headers: { "Content-Type": "application/json", Origin: ORIGIN } });
    expect(bare.status).toBe(401);
    expect(await count()).toBe(0);
  });

  test("256 KiB fit and one more byte does not", async () => {
    const pad = (size: number) => {
      const body = JSON.stringify(batch([failure()], { pad: "" }));
      return body.replace('"pad":""', `"pad":"${"x".repeat(size - body.length)}"`);
    };
    expect((await post(pad(256 * 1024))).status).toBe(200);
    expect((await post(pad(256 * 1024 + 1))).status).toBe(413);
  });

  test("a signed batch must still make sense", async () => {
    for (const [body, status] of [
      ["{", 400], ["[]", 400], [batch([failure()], { v: 2 }), 422], [batch([failure()], { source: "browser" }), 422], [batch([]), 422], [batch([{ ...failure(), extra: 1 }]), 422],
      [batch([failure()], { dropped: -1 }), 422], [batch([failure()], { dropped: "1" }), 422], [batch([failure()], { build: "main" }), 422], [batch(Array.from({ length: 501 }, () => failure())), 422],
      [{ v: 1, source: "api", dropped: 1 }, 422],
    ] as const) expect([body, (await post(body)).status]).toEqual([body, status]);
    expect(await (await post(batch([], { dropped: 9 }))).json()).toEqual({ accepted: 0, dropped: 9 });
  });

  test("another kind of content is refused", async () => {
    for (const type of ["application/x-www-form-urlencoded", "multipart/form-data", "application/jsonp", ""]) {
      expect((await post(batch([failure()]), { "Content-Type": type })).status).toBe(415);
    }
  });
});

describe("reading with the key", () => {
  const ROUTES = ["/v1/inbox", "/v1/issues/PERF-1", `/v1/issues/PERF-1/verify?build=${NEW}`, `/v1/code/${CODE}`, "/v1/events", "/v1/archive/export?day=2026-12-20"];

  test("every route stays shut without the key", async () => {
    for (const path of ROUTES) {
      for (const authorization of ["", "Bearer", "Bearer ", READ_KEY, `Basic ${READ_KEY}`, `Bearer ${READ_KEY}x`, `Bearer ${READ_KEY.slice(0, -1)}`, `Bearer ${READ_KEY} x`, `Bearer ${TICKET_SECRET}`, `Bearer ${ticket()}`]) {
        const response = await send(path, { headers: { Authorization: authorization } });
        expect([path, authorization, response.status]).toEqual([path, authorization, 401]);
        expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      }
      expect((await send(`${path}${path.includes("?") ? "&" : "?"}token=${READ_KEY}`)).status).toBe(401);
    }
  });

  test("a secret that is missing or short shuts its routes, even to someone who sends the same short one", async () => {
    for (const name of ["unset", "weak"]) {
      for (const path of ROUTES) for (const token of ["", "short", "undefined", READ_KEY]) expect((await get(path, { Authorization: `Bearer ${token}` }, name)).status).toBe(503);
      const shut = await beacon({ v: 1, ticket: ticket({ secret: "short" }), events: [load()] }, {}, name);
      expect([shut.status, shut.headers.get("Access-Control-Allow-Origin")]).toEqual([503, ORIGIN]);
      const body = JSON.stringify(batch([failure()]));
      for (const secret of ["short", "undefined", INGEST_SECRET]) expect((await post(body, { "X-Cozy-Perf-Signature": sign(body, secret) }, name)).status).toBe(503);
    }
    expect(await count()).toBe(0);
  });

  test("keys are compared whole", async () => {
    vi.stubGlobal("crypto", { subtle: { digest: crypto.subtle.digest.bind(crypto.subtle), timingSafeEqual: (a: ArrayBuffer, b: ArrayBuffer) => Buffer.from(a).equals(Buffer.from(b)) } });
    try {
      expect(await sameText("a", "a")).toBe(true);
      expect(await sameText("a", "ab")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("everything a beacon brings can be read back", async () => {
    await beacon({ v: 1, ticket: ticket(), events: [stuck({ trace: TRACE, photo_code: CODE, build: NEW })] });
    for (const path of ROUTES.slice(0, 5)) expect((await get(path)).headers.get("Cache-Control")).toBe("private, no-store");
    expect(await (await get("/v1/inbox?severity=high&days=7&limit=5")).json()).toMatchObject({ issues: [{ id: "PERF-1", severity: "high", kind: "stuck" }] });
    expect(await (await get("/v1/inbox?severity=critical")).json()).toMatchObject({ issues: [] });
    expect(await (await get("/v1/issues/PERF-1")).json()).toMatchObject({ issue: { id: "PERF-1", photo_codes: [CODE], reports: [{ trace: TRACE }] } });
    expect(await (await get(`/v1/issues/PERF-1/verify?build=${NEW.slice(0, 7)}`)).json()).toMatchObject({ stats: { launches: 1, stuck_count: 1, slo_met: false } });
    expect(await (await get(`/v1/code/${CODE}`)).json()).toMatchObject({ events: [{ trace: TRACE }] });
    expect(await (await get("/v1/events?limit=1")).json()).toMatchObject({ events: [{ trace: TRACE }] });
    const all = JSON.stringify(await Promise.all(ROUTES.slice(0, 5).map(async (path) => (await get(path)).text())));
    expect(all).not.toContain("0123456789abcdef");
  });

  test("how a load failed goes in scrubbed and comes back out by its code", async () => {
    const base = `${ORIGIN}/arcade/w/wl.eyJnIjoiYSJ9.c2lnbmF0dXJl`;
    const response = await beacon({ v: 1, ticket: ticket(), events: [stuck({
      trace: TRACE, photo_code: CODE, error_detail: `TypeError: no ${base}/engine/love.js?t=secretvalue:12:5 for kid@example.com at 192.0.2.7`,
      stack: `boot@${base}/index.html:3:1\nstart (${base}/engine/love.js:12:5)`, failed_asset: `${base}/engine/love.wasm?v=2`,
      breadcrumbs: ["+0.0s tap:bath-time", `+4.8s res-fail:${base}/engine/love.wasm`, "+5.1s console.error:Bearer abcdef.ghijk"], device: "390x844 dpr=3 pwa=1 mem=4g conn=4g online=1",
    })] });
    expect(await response.json()).toMatchObject({ accepted: 1 });
    const answer = await (await get(`/v1/code/${CODE}`)).text();
    expect(JSON.parse(answer).events).toMatchObject([{ photo_code: CODE, forensics: {
      error_detail: "TypeError: no /arcade/w/<ticket>/engine/love.js:12:5 for <email> at <ip>", failed_asset: "/arcade/w/<ticket>/engine/love.wasm",
      stack: "boot@/arcade/w/<ticket>/index.html:3:1\nstart (/arcade/w/<ticket>/engine/love.js:12:5)",
      breadcrumbs: ["+0.0s tap:bath-time", "+4.8s res-fail:/arcade/w/<ticket>/engine/love.wasm", "+5.1s console.error:Bearer <secret>"],
    } }]);
    const stored = JSON.stringify([await perf.sql("SELECT * FROM events"), await perf.sql("SELECT * FROM issues")]);
    for (const secret of ["wl.", "eyJn", "secretvalue", "kid@", "192.0.2.7", "abcdef.ghijk"]) expect(answer + stored).not.toContain(secret);
  });

  test("a failure with every field full fits one beacon, ticket and all", () => {
    const full = stuck({
      trace: TRACE, photo_code: CODE, build: NEW, request_id: `cz-${TRACE}-2`, connect_ms: 90, auth_ms: 160, manifest_ms: 420, download_ms: 21_400, error_detail: "e".repeat(240), stack: "s".repeat(700),
      failed_asset: "f".repeat(160), breadcrumbs: Array.from({ length: 12 }, () => "b".repeat(120)), device: "d".repeat(120),
    });
    expect(JSON.stringify({ v: 1, ticket: ticket(), events: [full] }).length).toBeLessThan(4096);
  });

  test("bad questions get a plain no", async () => {
    for (const [path, status] of [
      ["/v1/inbox?limit=0", 422], ["/v1/inbox?limit=101", 422], ["/v1/inbox?limit=1e1", 422], ["/v1/inbox?days=91", 422], ["/v1/inbox?severity=worst", 422], ["/v1/inbox?mine=1", 400],
      ["/v1/events?limit=-1", 422], ["/v1/issues/PERF-9", 404], ["/v1/issues/PERF-0", 404], ["/v1/issues/9", 404], ["/v1/issues/PERF-1/verify", 422], ["/v1/issues/PERF-1/verify?build=main", 422],
      [`/v1/issues/PERF-1/verify?build=${NEW}`, 404], ["/v1/code/CZ-CJF7-A8W6", 422], [`/v1/code/${"C".repeat(400)}`, 422], ["/v1/archive/export", 422], ["/v1/archive/export?day=2026-02-30", 422],
    ] as const) expect([path, (await get(path)).status]).toEqual([path, status]);
  });
});

describe("the archive", () => {
  const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

  test("a finished day comes out whole, one event on each line", async () => {
    const yesterday = Date.now() - DAY;
    await perf.setLimits({ verified: { burst: 1e6, perMinute: 30 } });
    await perf.setClock(yesterday);
    for (let n = 0; n < 5; n += 1) {
      await perf.ingest({ source: "browser", verified: true, subject: "0123456789abcdef", invalid: 0, events: Array.from({ length: 450 }, () => load({ at: yesterday }) as never) });
    }
    await perf.setClock(null);
    const response = await get(`/v1/archive/export?day=${dayOf(yesterday)}`);
    expect([response.status, response.headers.get("Content-Type"), response.headers.get("X-Cozy-Perf-Count"), response.headers.get("Cache-Control")])
      .toEqual([200, "application/x-ndjson", "2250", "private, no-store"]);
    const text = await response.text();
    expect(text.endsWith("\n")).toBe(true);
    const lines = text.trim().split("\n").map((line) => JSON.parse(line));
    expect(new Set(lines.map((line) => line.trace)).size).toBe(2250);
    expect(lines[0]).toMatchObject({ player: "0123456789abcdef", verified: true });
  });

  test("an empty day is empty, an open one and a pruned one are refused", async () => {
    const empty = await get(`/v1/archive/export?day=${dayOf(Date.now() - 2 * DAY)}`);
    expect([empty.status, empty.headers.get("X-Cozy-Perf-Count"), await empty.text()]).toEqual([200, "0", ""]);
    for (const [at, status] of [[Date.now(), 422], [Date.now() + DAY, 422], [Date.now() - 15 * DAY, 410]] as const) expect((await get(`/v1/archive/export?day=${dayOf(at)}`)).status).toBe(status);
  });
});

test("when the app is down the page is told to try later, and the log holds only the kind of error", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const secret = randomBytes(8).toString("hex");
  const env = { ...SECRETS, ALLOWED_ORIGINS: ORIGIN, PERF_APP: { ingest: () => Promise.reject(new TypeError(secret)) } } as unknown as Env;
  const response = await worker.fetch(new Request("https://x.test/v1/events", {
    method: "POST", headers: { Origin: ORIGIN, "Content-Type": "text/plain" }, body: JSON.stringify({ v: 1, events: [load()] }),
  }) as never, env);
  expect([response.status, response.headers.get("Access-Control-Allow-Origin"), response.headers.get("Retry-After")]).toEqual([503, ORIGIN, "60"]);
  expect(JSON.stringify([await response.text(), log.mock.calls])).not.toContain(secret);
  expect(log).toHaveBeenCalledWith("Perf request failed", "TypeError");
  log.mockRestore();
});
