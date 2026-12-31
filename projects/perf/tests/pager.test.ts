import { join } from "node:path";
import { Miniflare, type ReplaceWorkersTypes } from "miniflare";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { RELAY_URL } from "../src/pager";
import type { LoadEvent } from "../src/contract";
import type { PerfDO } from "./fixture";
import { BASE, CODE, NOW, OLD, bundle, perfWorker, trace } from "./runtime";

const MINUTE = 60_000;
const NTFY = "https://ntfy.sh/";
const ADMIN = "admin-only-test-key".repeat(2);
const READ = "read-only-test-key".repeat(2);
const FIXER = "https://fixer.test/hook";
let runtime: Miniflare;
let perf: ReturnType<ReplaceWorkersTypes<DurableObjectNamespace<PerfDO>>["getByName"]>;

beforeAll(async () => {
  const manifest = await bundle(join(import.meta.dirname, "../../../infra/apps/perf-ingest/src/index.ts"));
  runtime = new Miniflare({ cf: false, workers: [
    { config: {
      ...BASE, name: "ingest", manifest,
      env: {
        PERF_APP: { type: "worker", worker: "perf", exportName: "PerfIngest" },
        PERF_CLI_READ_KEY: { type: "text", value: READ },
        PERF_PAGER_ADMIN_KEY: { type: "text", value: ADMIN },
      },
    } },
    await perfWorker(),
  ] });
  await runtime.ready;
  const { PERF } = await runtime.getBindings<{ PERF: ReplaceWorkersTypes<DurableObjectNamespace<PerfDO>> }>("perf");
  perf = PERF.getByName("singleton");
}, 30_000);
afterAll(async () => { await runtime?.dispose(); });
beforeEach(async () => {
  await perf.clear();
  await perf.setClock(NOW);
  await perf.setPager({ NTFY_TOPIC: "topic", PAGER_FIXER_URL: FIXER });
});

const stuck = (extra: Partial<LoadEvent> = {}): LoadEvent => ({
  v: 1, id: "0123456789abcdef", at: NOW, trace: trace(), stage: "download", status: "stuck", outcome: "stuck", error_class: "stalled",
  app: "commons", surface: "kids", game: "snow-friends", build: OLD, photo_code: CODE, ...extra,
});
const send = (events: LoadEvent[], player: string | null = "aaaaaaaaaaaaaaaa") =>
  perf.ingest({ source: "browser", verified: player !== null, subject: player ?? "address", invalid: 0, events });
const ring = async (after = 0) => {
  await perf.setClock(NOW + after);
  return perf.ring();
};
const titles = ({ posts }: Awaited<ReturnType<typeof ring>>) => posts.map(({ url, body }) => (url === NTFY ? body.title : url));

test.each([["signed in", "aaaaaaaaaaaaaaaa"], ["signed out", null]])("the first failure of someone %s pages at once", async (_, player) => {
  await send([stuck({ prior_paint: false })], player);
  const { posts: [page] } = await ring();
  expect(page).toMatchObject({ url: NTFY, body: { topic: "topic", title: "snow-friends did not open", priority: 4 } });
  expect(page.body.message).toContain(`cozy perf code ${CODE}`);
  expect(page.body.message).toContain("no previous paint recorded");
  expect(JSON.stringify(page)).not.toContain("aaaaaaaaaaaaaaaa");
});

test.each(["unsure", "session_error", "session_timeout", "shelf_error"])("%s is a failure people see too", async (outcome) => {
  await send([stuck({ outcome, status: "error" })]);
  expect(titles(await ring())).toHaveLength(1);
});

test("good loads, someone giving up early and a device without a network do not page", async () => {
  await send([
    stuck({ stage: "ready", status: "ready", outcome: "painted", error_class: null, photo_code: null }),
    stuck({ status: "loading", outcome: "aborted", error_class: null, photo_code: null }), stuck({ error_class: "offline" }),
  ]);
  expect(await ring()).toEqual({ posts: [], wake: null });
});

test("a game that the device closed pages nobody, and how a load failed never goes to ntfy", async () => {
  await send([stuck({ stage: "play", status: "error", outcome: "killed", error_class: "unknown", photo_code: null, play_ms: 60_000 })]);
  expect(await ring()).toEqual({ posts: [], wake: null });
  await send([stuck({ error_detail: "TypeError: private words", stack: "at private words", breadcrumbs: ["+0.0s private words"], device: "390x844" })]);
  const { posts } = await ring();
  expect(posts.length).toBeGreaterThan(0);
  expect(JSON.stringify(posts)).not.toMatch(/private words|390x844/);
});

test("a good load followed by network or bad_data play incidents does not page", async () => {
  const playTrace = trace();
  await send([
    stuck({ id: "0000000000000001", trace: playTrace, stage: "ready", status: "ready", outcome: "painted", error_class: null, photo_code: null, first_frame_ms: 900 }),
    stuck({ id: "0000000000000002", trace: playTrace, stage: "play", status: "error", outcome: undefined, error_class: "network", photo_code: null, play_ms: 12_000 }),
    stuck({ id: "0000000000000003", trace: playTrace, stage: "play", status: "error", outcome: undefined, error_class: "bad_data", photo_code: null, play_ms: 15_000 }),
  ]);
  expect(await ring()).toEqual({ posts: [], wake: null });
});

test("automatic chunk retries stay quiet until the error screen appears", async () => {
  const retry = stuck({ surface: "commons", stage: "chunk", error_class: "chunk_load", status: "retry", outcome: undefined, photo_code: null });
  await send([retry], null);
  expect(await ring()).toEqual({ posts: [], wake: null });
  await send([{ ...retry, status: "error", photo_code: CODE }], null);
  expect(titles(await ring())).toHaveLength(1);
});

test("leaving a failure screen pages if nothing came before, and only then", async () => {
  const lost = stuck({ status: "loading", outcome: "aborted" });
  await send([lost]);
  expect(titles(await ring())).toHaveLength(1);
  const told = stuck();
  await send([told]);
  await ring(6 * MINUTE);
  await ring(17 * MINUTE);
  await send([{ ...told, status: "loading", outcome: "aborted" }]);
  expect((await ring(30 * MINUTE)).posts).toEqual([]);
});

test("repeats are gathered for five minutes, and quiet closes the page", async () => {
  await send([stuck()]);
  expect(titles(await ring())).toEqual(["snow-friends did not open"]);
  await perf.setClock(NOW + MINUTE);
  await send([stuck(), stuck()]);
  expect(await ring(MINUTE)).toEqual({ posts: [], wake: NOW + 5 * MINUTE });
  expect(titles(await ring(5 * MINUTE))).toEqual(["Still failing: 3 loads"]);
  expect((await ring(10 * MINUTE)).posts).toEqual([]);
  expect(await ring(11 * MINUTE)).toMatchObject({ posts: [{ body: { title: "No new failures for 10 minutes" } }], wake: null });
  await send([stuck({ at: NOW + 11 * MINUTE })]);
  expect(titles(await ring(12 * MINUTE))).toEqual(["snow-friends did not open"]);
});

test("a page that could not be sent is tried until it is, and survives a restart", async () => {
  await perf.setPager({ NTFY_TOPIC: "topic" }, { ntfy: 429 });
  await send([stuck()]);
  expect(await ring()).toMatchObject({ posts: [{}], wake: NOW + MINUTE / 2 });
  await perf.forget();
  expect(await perf.pager()).toMatchObject({ pages: [{ delivery_error: "http_429" }] });
  expect(await ring(MINUTE / 2)).toMatchObject({ posts: [{}], wake: NOW + 1.5 * MINUTE });
  await perf.setPager({ NTFY_TOPIC: "topic" });
  expect(titles(await ring(1.5 * MINUTE))).toEqual(["snow-friends did not open"]);
  expect(await perf.pager()).toMatchObject({ pages: [{ delivery_error: null }] });
});

test("without a topic the failure is kept, and the pager says it is not set up", async () => {
  await perf.setPager({});
  await send([stuck()]);
  expect((await ring()).posts).toEqual([]);
  expect(await perf.pager()).toMatchObject({ configured: false, pages: [{ count: 1, told: 0, failed_sends: 1, closed_at: null }] });
});

test("the three games of 2026-12-27 call the fixer once, with nothing a player sent", async () => {
  await send([stuck({ game: "gobble-town" }), stuck(), stuck({ game: "splash-pond" })]);
  const { posts } = await ring();
  expect(posts.map(({ url }) => url)).toEqual([NTFY, FIXER]);
  expect(posts[0].body.priority).toBe(5);
  expect(posts[1].body).toEqual({ event: "arcade_failure_confirmed", page: expect.any(Number) });
  await send([stuck()]);
  expect(titles(await ring(6 * MINUTE))).toEqual(["Still failing: 4 loads"]);
});

test("late deliveries page with their original date but cannot confirm a current outage", async () => {
  const at = NOW - 24 * 60 * MINUTE;
  await send([stuck({ at }), stuck({ at, game: "gobble-town" }), stuck({ at, game: "splash-pond" })]);
  const { posts } = await ring();
  expect(posts).toHaveLength(1);
  expect(posts[0].body.title).toBe("Earlier browser timestamps");
  expect(posts[0].body.message).toContain(new Date(at).toISOString());
  expect(await perf.pager()).toMatchObject({ pages: [{ fixer_at: null }] });
});

test("one failure, or any number from people signed out, never calls the fixer", async () => {
  await send([stuck()]);
  await send([stuck({ game: "a" }), stuck({ game: "b" }), stuck({ game: "c" }), stuck({ game: "d" })], null);
  expect(titles(await ring())).not.toContain(FIXER);
});

test("a server error on the same trace does not hide the failure a player saw", async () => {
  const seen = stuck({ stage: "connect", status: "error", outcome: "session_error", error_class: "http_5xx" });
  await perf.ingest({ source: "api", build: OLD, lost: 0, invalid: 0, events: [
    { v: 1, at: NOW, event: "server_error", route: "/arcade/sessions", status: 500, request_id: `cz-${seen.trace}-1` },
  ] });
  await send([seen]);
  expect(titles(await ring())).toEqual(["snow-friends did not open"]);
});

test("a failure pages even when the limits drop its event", async () => {
  await perf.setLimits({ verified: { burst: 1, perMinute: 1 } });
  expect(await send([stuck({ game: "a" }), stuck({ game: "b" })])).toMatchObject({ accepted: 1, dropped: 1 });
  expect((await perf.pager())).toMatchObject({ pages: [{ count: 2 }] });
  await perf.clear();
  await perf.setPager({ NTFY_TOPIC: "topic" });
  await perf.setLimits({ rowWritesPerDay: 0, reservedWrites: 0 });
  expect(await send([stuck()])).toMatchObject({ accepted: 0 });
  expect(titles(await ring())).toEqual(["snow-friends did not open"]);
});

test("a copy that comes after its page closed does not page again", async () => {
  const told = stuck();
  await send([told]);
  await ring();
  await ring(11 * MINUTE);
  await send([told]);
  expect((await ring(12 * MINUTE)).posts).toEqual([]);
});

test("a game that may be playing pages quietly and never calls the fixer", async () => {
  const unsure = (game: string) => stuck({ game, outcome: "unsure", status: "slow", stage: "warm" });
  await send([unsure("a"), unsure("b"), unsure("c")]);
  const { posts } = await ring();
  expect(posts).toMatchObject([{ body: { title: "c may not have opened", priority: 3 } }]);
});

test("people signed out are gathered for half an hour", async () => {
  await send([stuck()], null);
  await ring();
  await send([stuck()], null);
  expect(await ring(6 * MINUTE)).toEqual({ posts: [], wake: NOW + 30 * MINUTE });
});

test("the page says what the browser saw", async () => {
  await send([stuck({
    browser: "Safari 27", probe: "both", game_status: 200, cover: "missing", retries: 1, nav_type: "back_forward", page_age_s: 720, session_ms: 345,
  })]);
  const { posts: [{ body }] } = await ring();
  expect(body.message).toContain("Safari 27, no frame load recorded, server and game page answer, picture missing, try 2, page opened by back_forward, tab open 12 min");
  expect(await perf.pager()).toMatchObject({ pages: [{ launches: [{ evidence: { session_ms: 345 } }] }] });
});

test("the object wakes itself to send a page", async () => {
  await perf.setClock(null);
  await perf.setRealAlarm(true);
  try {
    await send([stuck({ at: Date.now() })]);
    await expect.poll(() => perf.sent(), { timeout: 5_000 }).toBe(1);
  } finally {
    await perf.setRealAlarm(false);
  }
});

test("asking about the pager mends an open page that lost its alarm", async () => {
  await send([stuck()]);
  await ring();
  expect(await perf.lastWake()).toBeNull();
  await perf.pager();
  expect(await perf.lastWake()).toBe(NOW + 10 * MINUTE);
});

test("the fixer is called at most three times a day", async () => {
  let calls = 0;
  for (let n = 0; n < 5; n += 1) {
    const at = NOW + n * 60 * MINUTE;
    await perf.setClock(at);
    await send([stuck({ at })]);
    await send([stuck({ at })], "bbbbbbbbbbbbbbbb");
    calls += titles(await ring(n * 60 * MINUTE)).filter((title) => title === FIXER).length;
    await ring((n * 60 + 11) * MINUTE);
  }
  expect(calls).toBe(3);
});

test("a timeout uses the API relay and only a receipt clears pending loads", async () => {
  const env = { NTFY_TOPIC: "topic", NTFY_TOKEN: "private", PAGER_RELAY_KEY: "k".repeat(64) };
  await perf.setPager(env, { ntfy: "timeout", relay: 502 });
  await send([stuck()]);
  const { posts } = await ring();
  expect(posts.map(p => p.url)).toEqual([NTFY, "https://api.cozycommons.dev/internal/perf/page"]);
  expect(posts[1].body).toEqual({ sent: Math.floor(NOW / 1000), page: posts[0].body });
  expect(JSON.stringify(posts[1])).not.toContain("private");
  expect(await perf.pager()).toMatchObject({ pages: [{ told: 0, delivery_error: "timeout_relay_http_502" }] });
  await perf.setPager(env, { ntfy: "timeout" });
  await ring(MINUTE / 2);
  expect(await perf.pager()).toMatchObject({ pages: [{ told: 1, failed_sends: 0, delivery_error: null }] });
  await ring(11 * MINUTE);
  expect(await perf.pager()).toMatchObject({ pages: [{ closed_at: expect.any(String) }] });
});

const configured = { NTFY_TOPIC: "topic", PAGER_RELAY_KEY: "k".repeat(64), NTFY_TOKEN: "private" };

test.each([429, 500, 503, 599, "network", "timeout", "invalid_receipt"] as const)("a direct %s tries the relay immediately", async (ntfy) => {
  await perf.setPager(configured, { ntfy });
  await send([stuck()]);
  expect(await ring()).toMatchObject({ posts: [{ url: NTFY }, { url: RELAY_URL }], wake: NOW + 10 * MINUTE });
  expect(await perf.pager()).toMatchObject({ relay_configured: true, pages: [{ told: 1, failed_sends: 0, delivery_error: null }] });
  expect((await ring(MINUTE)).posts).toEqual([]);
});

test("a failed delivery pair cannot suppress or repeat a confirmed fix", async () => {
  await perf.setPager({ ...configured, PAGER_FIXER_URL: FIXER }, { ntfy: 429, relay: 502 });
  await send([stuck()]);
  await send([stuck()], "bbbbbbbbbbbbbbbb");
  expect((await ring()).posts.map(p => p.url)).toEqual([NTFY, RELAY_URL, FIXER]);
  expect((await ring(MINUTE / 2)).posts.map(p => p.url)).toEqual([NTFY, RELAY_URL]);
  expect(await perf.pager()).toMatchObject({ pages: [{ told: 0, failed_sends: 2, fixer_at: expect.any(String) }] });
});

test("a rejected relay retains both causes across restart and retries the pair after one backoff", async () => {
  await perf.setPager(configured, { ntfy: 429, relay: 502 });
  await send([stuck()]);
  expect(await ring()).toMatchObject({ posts: [{ url: NTFY }, { url: RELAY_URL }], wake: NOW + MINUTE / 2 });
  await perf.forget();
  expect(await perf.pager()).toMatchObject({ pages: [{ told: 0, failed_sends: 1, delivery_error: "http_429_relay_http_502" }] });
  expect((await ring(MINUTE / 2 - 1)).posts).toEqual([]);
  await perf.setPager(configured, { ntfy: 503 });
  expect((await ring(MINUTE / 2)).posts.map(p => p.url)).toEqual([NTFY, RELAY_URL]);
  expect(await perf.pager()).toMatchObject({ pages: [{ told: 1, failed_sends: 0, delivery_error: null }] });
});

test("permanent errors and missing relay configuration never bounce through the API", async () => {
  await perf.setPager(configured, { ntfy: 403 });
  expect(await perf.testPager()).toMatchObject({ ok: false, channel: "ntfy", delivery_error: "http_403" });
  await perf.setPager({ NTFY_TOPIC: "topic", PAGER_RELAY_KEY: " " }, { ntfy: 503 });
  expect(await perf.testPager()).toMatchObject({ ok: false, relay_configured: false, delivery_error: "http_503" });
  expect(await perf.testPager("relay")).toMatchObject({ ok: false, channel: "relay", delivery_error: "relay_unconfigured" });
  await perf.setPager({ NTFY_TOPIC: " " });
  expect(await perf.testPager()).toMatchObject({ ok: false, configured: false, delivery_error: "topic_missing" });
  expect((await ring()).posts.map(p => p.url)).toEqual([NTFY, NTFY]);
});

test("diagnostics use real delivery logic without events, pages, alarms or fixer calls", async () => {
  await perf.setPager(configured);
  const status = { configured: true, relay_configured: true };
  expect(await perf.testPager()).toEqual({ ...status, ok: true, channel: "ntfy", delivery_error: null });
  expect(await perf.testPager("relay")).toEqual({ ...status, ok: true, channel: "relay", delivery_error: null });
  await perf.setPager(configured, { ntfy: 429 });
  expect(await perf.testPager()).toEqual({ ...status, ok: true, channel: "relay", direct_error: "http_429", delivery_error: null });
  await perf.setPager(configured, { relay: 403 });
  expect(await perf.testPager("relay")).toEqual({ ...status, ok: false, channel: "relay", delivery_error: "relay_http_403" });
  expect(await perf.pager()).toEqual({ ...status, fixer: false, pages: [] });
  expect(await perf.sql("SELECT * FROM events")).toEqual([]);
  expect(await perf.sql("SELECT * FROM rollups_hourly")).toEqual([]);
  const { posts, wake } = await ring();
  expect(posts.map(p => p.url)).toEqual([NTFY, RELAY_URL, NTFY, RELAY_URL, RELAY_URL]);
  expect(wake).toBeNull();
});

const probe = (body = "", key = ADMIN, method = "POST", type = "application/json") => runtime.dispatchFetch("https://ingest.test/v1/pager/test", {
  method, headers: { Authorization: `Bearer ${key}`, "Content-Type": type }, ...(body && { body }),
});

test("only an admin can send a fixed probe through the ingest Worker", async () => {
  await perf.setPager(configured);
  expect((await probe("", READ)).status).toBe(401);
  expect((await probe("", "")).status).toBe(401);
  expect((await probe("", ADMIN, "GET")).status).toBe(405);
  expect((await probe("x".repeat(257))).status).toBe(413);
  expect((await probe("{}", ADMIN, "POST", "text/plain")).status).toBe(415);
  for (const bad of ['{"via":"other"}', '{"message":"custom"}', 'null', '[]', '{']) expect((await probe(bad)).status).toBe(422);
  expect(await perf.sent()).toBe(0);
  const status = { configured: true, relay_configured: true };
  expect(await (await probe()).json()).toEqual({ ...status, channel: "ntfy", delivery_error: null, ok: true });
  await perf.setPager(configured, { ntfy: 503, relay: 429 });
  expect(await (await probe("{}")).json()).toEqual({
    ...status, channel: "relay", direct_error: "http_503", delivery_error: "http_503_relay_http_429", ok: false,
  });
  expect(await (await probe('{"via":"relay"}')).json()).toEqual({ ...status, channel: "relay", delivery_error: "relay_http_429", ok: false });
  const read = await runtime.dispatchFetch("https://ingest.test/v1/pager", { headers: { Authorization: `Bearer ${READ}` } });
  expect(await read.json()).toEqual({ ...status, pages: [], fixer: false });
  expect((await ring()).posts.map(p => p.url)).toEqual([NTFY, NTFY, RELAY_URL, RELAY_URL]);
});
