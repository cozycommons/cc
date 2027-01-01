import { readFileSync } from "node:fs";
import { Miniflare, type ReplaceWorkersTypes } from "miniflare";
import { parseConfigFileTextToJson } from "typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { dayStart, readLoadEvent, readServerEvent, scrub, type LoadEvent, type ServerEvent } from "../src/contract";
import scrubbing from "../../../packages/cozy-perf/tests/scrub-vectors.json";
import { bucketOf, bucketPercentile, burst, emptyBuckets, percentile } from "../src/rows";
import type { PerfDO } from "./fixture";
import { CODE, NEW, NOW, OLD, TRACE, perfWorker, trace } from "./runtime";

const USER = "10000000-0000-4000-8000-000000000001";
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
let runtime: Miniflare;
let perf: ReturnType<ReplaceWorkersTypes<DurableObjectNamespace<PerfDO>>["getByName"]>;

beforeAll(async () => {
  runtime = new Miniflare({ cf: false, workers: [await perfWorker()] });
  await runtime.ready;
  const { PERF } = await runtime.getBindings<{ PERF: ReplaceWorkersTypes<DurableObjectNamespace<PerfDO>> }>();
  perf = PERF.getByName("singleton");
}, 30_000);
afterAll(async () => { await runtime?.dispose(); });
beforeEach(async () => {
  await perf.clear();
  await perf.setClock(NOW);
});

const load = (extra: Partial<LoadEvent> = {}): LoadEvent => ({
  v: 1, id: "0123456789abcdef", at: NOW, trace: trace(), stage: "ready", status: "ready", outcome: "painted", app: "commons", surface: "kids",
  game: "bath-time", build: OLD, cache: "miss", ready_ms: 800, first_frame_ms: 900, ...extra,
});
const stuck = (extra: Partial<LoadEvent> = {}) => load({
  stage: "download", status: "stuck", outcome: "stuck", error_class: "stalled", ready_ms: undefined, first_frame_ms: undefined, ...extra,
});
/** As it arrives, without the names that have no value. */
const sent = (): object => JSON.parse(JSON.stringify(stuck()));
const failure = (extra: Partial<ServerEvent> = {}): ServerEvent => ({
  v: 1, at: NOW, event: "server_error", route: "/arcade/package", method: "GET", status: 500, duration_ms: 12, project: "arcade", ...extra,
});
const browser = (events: LoadEvent[], subject = "aaaaaaaaaaaaaaaa", verified = true) =>
  perf.ingest({ source: "browser", verified, subject, invalid: 0, events });
const api = (events: ServerEvent[], extra: { build?: string | null; lost?: number } = {}) =>
  perf.ingest({ source: "api", build: null, lost: 0, invalid: 0, events, ...extra });
const inbox = async () => (await perf.inbox({ severity: null, days: 90, limit: 100 })).issues;
const today = async () => (await perf.sql("SELECT * FROM daily_caps"))[0];
const dropped = async () => JSON.parse(String((await today())?.dropped ?? "{}"));
const count = async (table: string) => Number((await perf.sql(`SELECT COUNT(*) AS n FROM ${table}`))[0].n);

function request(path: string, init: { method?: string; body?: string; headers?: Record<string, string>; user?: string | null; role?: string } = {}) {
  const { user = USER, role = "owner", ...rest } = init;
  return runtime.dispatchFetch(new URL(path, "https://perf.test"), {
    ...rest, headers: { ...(user === null ? {} : { "X-Commons-App-User": user, "X-Commons-App-Role": role }), ...rest.headers },
  });
}

describe("the contract", () => {
  test("takes events of the shared schema and nothing else", () => {
    const event = load();
    expect(readLoadEvent(event)).toEqual(event);
    const wrong = [
      null, [], "x", { ...load(), extra: 1 }, { ...load(), trace: "short" }, { ...load(), stage: "dance" }, { ...load(), ready_ms: -1 }, { ...load(), ready_ms: 300_001 },
      { ...load(), at: 1.5 }, { ...load(), at: null }, { ...load(), game: "../../etc" }, { ...load(), build: "main" }, { ...load(), v: 2 }, { ...load(), photo_code: "CZ-UUUU-UUUU" },
      { ...load(), __proto__: { status: "ready" }, status: undefined }, { ...load(), constructor: "x" },
    ];
    for (const each of wrong) expect(readLoadEvent(each)).toBeNull();
    expect(readLoadEvent({ ...load(), photo_code: null, parent_trace: null, error_class: null })).not.toBeNull();
  });

  test("cuts and cleans the free text of an API event", () => {
    expect(readServerEvent(failure({ route: `/x\n\u001b[31m${"y".repeat(400)}` }))?.route).toMatch(/^\/x {2}\[31my{192}$/);
    expect(readServerEvent(failure({ status: 999 }))).toBeNull();
  });

  test("takes secrets, addresses and people out of what a page wrote, and does it once", () => {
    for (const { in: text, out } of scrubbing.vectors) {
      expect(scrub(text, 240)).toBe(out);
      expect(scrub(out, 240)).toBe(out);
    }
  });

  test("never leaves half a secret at a cut, and stays quick on text made to be slow", () => {
    const secret = "wl.abcdefghijklmnop.qrstuvwxyz012345";
    for (let pad = 180; pad < 260; pad += 1) expect(scrub(`${"x ".repeat(pad / 2)}/arcade/w/${secret}/a.js`, 240)).not.toMatch(/wl\.|abcdef/);
    expect(scrub(`${"a ".repeat(1990)}${secret}${"b".repeat(200)}`, 4000)).not.toContain("wl.");
    const started = performance.now();
    for (const evil of ["?", "a@", "0:", ":", "token", "a-", "a_1", "/arcade/w/", "eyJ.", "://", "?:1", "1.", "\n"]) scrub(evil.repeat(100_000), 700);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("cuts what says how a load failed, and never drops the failure for it", () => {
    const event = readLoadEvent({
      ...sent(), error_detail: `Error: no\nmore ${"e ".repeat(300)}`, stack: `boot@https://x.test/arcade/w/wl.abc.def/a.js?t=1:2:3\n${"f ".repeat(600)}`,
      failed_asset: `https://x.test/arcade/w/wl.abc.def/${"d/".repeat(200)}`, breadcrumbs: Array.from({ length: 40 }, (_, n) => `+${n}.0s stage:${"s ".repeat(90)}`), device: "d ".repeat(200),
    });
    expect(event?.error_detail).toMatch(/^Error: no more e/);
    expect(event?.stack).toMatch(/^boot@\/arcade\/w\/<ticket>\/a\.js:2:3\nf/);
    expect([event?.error_detail, event?.stack, event?.failed_asset, event?.device].map((text) => text?.length)).toEqual([240, 700, 160, 120]);
    expect(event?.breadcrumbs).toHaveLength(12);
    expect(event?.breadcrumbs?.at(-1)).toMatch(/^\+39\.0s/);
    expect(Math.max(...event?.breadcrumbs?.map(({ length }) => length) ?? [])).toBe(120);

    const longTicket = `wl.${"x".repeat(218)}`;
    const { outcome: _outcome, ...base } = sent() as LoadEvent;
    const shareEvent = readLoadEvent({
      ...base, stage: "play", status: "error", error_class: "network",
      failed_asset: "arcade/s/AbCdEf1234567890/audio/cat.mp3",
      error_detail: `404 arcade/w/${longTicket}/audio/cat.mp3`,
    });
    expect(shareEvent).toMatchObject({
      failed_asset: "arcade/s/<ticket>/audio/cat.mp3",
      error_detail: "404 arcade/w/<ticket>/audio/cat.mp3",
    });
    const ticketEvent = readLoadEvent({
      ...base, stage: "play", status: "error", error_class: "network",
      failed_asset: `arcade/w/${longTicket}/audio/cat.mp3`,
    });
    expect(ticketEvent?.failed_asset).toBe("arcade/w/<ticket>/audio/cat.mp3");
  });

  test("refuses the wrong kind of value for them", () => {
    for (const wrong of [{ error_detail: 5 }, { stack: ["a"] }, { breadcrumbs: "a" }, { breadcrumbs: [1] }, { breadcrumbs: [["a"]] }, { device: {} }, { play_ms: -1 }, { play_ms: 86_400_001 }]) {
      expect(readLoadEvent({ ...sent(), ...wrong })).toBeNull();
    }
    expect(readLoadEvent({ ...sent(), breadcrumbs: [], play_ms: 3_600_000 })).toMatchObject({ breadcrumbs: [], play_ms: 3_600_000 });
  });

  test("knows a real day", () => {
    expect(dayStart("2026-12-20")).toBe(Date.parse("2026-12-20T00:00:00Z"));
    for (const day of ["2026-02-30", "2026-13-01", "20261220", "", "2026-12-20T00:00"]) expect(dayStart(day)).toBeNull();
  });
});

describe("the numbers", () => {
  test("a load at the target is in time, and one over it is not", () => {
    const at = (ms: number) => { const buckets = emptyBuckets(); buckets[bucketOf(ms)] += 1; return bucketPercentile(buckets, 0.99); };
    expect([at(10_000), at(10_001), at(0), at(999_999)]).toEqual([10_000, 15_000, 250, 300_000]);
    expect(bucketPercentile(emptyBuckets(), 0.5)).toBeNull();
  });

  test("percentiles are the ones the Commons API gives", () => {
    const values = Array.from({ length: 200 }, (_, n) => n + 1);
    expect([percentile(values, 0.5), percentile(values, 0.99), percentile([5], 0.99), percentile([], 0.99)]).toEqual([101, 199, 5, null]);
  });

  test("a burst needs enough times close together, and a new one among them", () => {
    const times = (...at: number[]) => at.map((each) => ({ at: Math.abs(each), fresh: each < 0 }));
    expect(burst(times(1, 2, -3), 3, 10)).toBe(true);
    expect(burst(times(1, 2, 3, -99), 3, 10)).toBe(false);
    expect(burst(times(1, -20), 2, 10)).toBe(false);
    expect(burst(times(-1), 2, 10)).toBe(false);
  });
});

test("the Worker has no public address", () => {
  const { config, error } = parseConfigFileTextToJson("wrangler.jsonc", readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  expect(error).toBeUndefined();
  expect(config).toMatchObject({ workers_dev: false, preview_urls: false, migrations: [{ tag: "v1", new_sqlite_classes: ["PerfDO"] }] });
  expect(config.routes).toBeUndefined();
});

describe("schema and ingest", () => {
  test("has every table, and finds a photo code by an index", async () => {
    const names = (await perf.sql("SELECT name FROM sqlite_master WHERE type = 'table'")).map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(["events", "incidents", "issues", "rollups_hourly", "daily_caps", "snapshot_cache", "builds"]));
    const [plan] = await perf.sql("EXPLAIN QUERY PLAN SELECT body FROM incidents WHERE trace_prefix = '4f3a91c' ORDER BY seq DESC LIMIT 20");
    expect(plan.detail).toMatch(/USING INDEX incidents_by_trace/);
  });

  test("counts what it wrote, exactly as SQLite reports it", async () => {
    await browser([load(), stuck()]);
    const { row_writes: writes, accepted } = await today();
    // 2 events and their keys, an incident and its key, a line of the hour, an issue and its key, a build and its key, the counts.
    expect(accepted).toBe(2);
    expect(Number(writes)).toBeGreaterThanOrEqual(12);
    expect(Number(writes)).toBeLessThanOrEqual(16);
  });

  test("the same beacon twice counts once", async () => {
    const events = [load(), stuck()];
    expect(await browser(events)).toEqual({ accepted: 2, dropped: 0, retryAfter: null });
    expect(await browser(events)).toEqual({ accepted: 0, dropped: 2, retryAfter: null });
    expect(await count("events")).toBe(2);
    expect((await inbox())[0].event_count).toBe(1);
    await api([failure()]);
    await api([failure(), failure({ at: NOW + 1 })]);
    expect(await count("events")).toBe(4);
    expect(await dropped()).toEqual({ duplicate: 3 });
  });

  test("one launch that says ready and then painted is one launch, timed by its first frame", async () => {
    const id = trace();
    await browser([load({ trace: id, outcome: "ready", ready_ms: 700, first_frame_ms: undefined })]);
    await browser([load({ trace: id, outcome: "painted", ready_ms: 700, first_frame_ms: 4800 })]);
    const [line] = await perf.sql("SELECT launches, samples, buckets, cache_miss FROM rollups_hourly");
    expect(line).toMatchObject({ launches: 1, samples: 1 });
    expect(bucketPercentile(JSON.parse(String(line.buckets)), 0.5)).toBe(5000);
  });

  test("an hour's line keeps loads, reloads, failures and what the cache did", async () => {
    await browser([
      load({ cache: "hit" }), load({ cache: "partial" }), load({ cache: "evicted" }), stuck(), load({ outcome: "shelf_error", status: "error", error_class: "timeout" }),
      load({ outcome: "reloaded", status: "retry" }),
    ]);
    const [line] = await perf.sql("SELECT * FROM rollups_hourly");
    expect(line).toMatchObject({
      app: "commons", surface: "kids", name: "bath-time", launches: 6, samples: 3, cache_hit: 1, cache_partial: 1, cache_miss: 3, cache_evicted: 1, reloads: 1,
      rage_reloads: 0, stuck: 1, errors: 1,
    });
  });

  test("a clock that is wrong cannot put an event in the future or in the far past", async () => {
    await browser([load({ at: NOW + 40 * DAY }), load({ at: NOW - 15 * DAY })]);
    const { events } = await perf.events(10);
    expect(events.map(({ at }) => at)).toEqual([new Date(NOW).toISOString()]);
    expect(await dropped()).toEqual({ stale: 1 });
  });

  test("old rows go when new ones come, and good loads never set a timer", async () => {
    await browser([stuck({ trace: TRACE })]);
    await perf.setClock(NOW + 15 * DAY);
    await browser([load({ at: NOW + 15 * DAY })]);
    expect([await count("events"), await count("incidents")]).toEqual([1, 1]);
    await perf.setClock(NOW + 91 * DAY);
    await browser([load({ at: NOW + 91 * DAY })]);
    expect([await count("events"), await count("incidents"), await count("rollups_hourly")]).toEqual([1, 0, 3]);
    await perf.setClock(NOW + 401 * DAY);
    await browser([load({ at: NOW + 401 * DAY })]);
    expect([await count("rollups_hourly"), await count("daily_caps")]).toEqual([3, 3]);
    // Only an open page may wake the object: see pager.test.ts.
    const source = readFileSync(new URL("../src/perf-do.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/setInterval|setTimeout/);
    expect(source.match(/setAlarm/g)).toHaveLength(1);
  });
});

describe("the inbox", () => {
  test("one stuck launch opens an issue, and the next one joins it", async () => {
    await browser([stuck({ trace: TRACE, photo_code: CODE, request_id: `cz-${TRACE}-2` })]);
    await browser([stuck()], "bbbbbbbbbbbbbbbb");
    const issues = await inbox();
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      id: "PERF-1", kind: "stuck", status: "new", severity: "high", title: "bath-time got stuck in download", game: "bath-time", event_count: 2, affected: 2,
      first_seen_sha: OLD, reopened_count: 0,
    });
    const [{ fingerprint, affected_pseudonyms: players }] = await perf.sql("SELECT fingerprint, affected_pseudonyms FROM issues");
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(String(players))).toEqual(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]);
    const found = await perf.issue("PERF-1");
    expect(found?.issue.request_ids).toEqual([`cz-${TRACE}-2`]);
    expect(found?.issue.photo_codes).toEqual([CODE]);
    expect(JSON.stringify([issues, found, await perf.events(10), (await perf.snapshot()).body])).not.toMatch(/"a{16}\\?"|"b{16}\\?"/);
  });

  test("a different game, stage or error is a different issue", async () => {
    await browser([stuck(), stuck({ game: "snack-time" }), stuck({ stage: "warm" }), stuck({ error_class: "timeout" }), stuck({ surface: "arcade" })]);
    expect(await inbox()).toHaveLength(5);
  });

  test("automatic chunk retries stay searchable without opening an issue", async () => {
    const retry = stuck({ stage: "chunk", error_class: "chunk_load", status: "retry", outcome: undefined, photo_code: null });
    await browser([retry]);
    expect((await perf.events(1)).events).toMatchObject([{ stage: "chunk", status: "retry" }]);
    expect(await inbox()).toEqual([]);
    await browser([{ ...retry, status: "error", photo_code: CODE }]);
    expect(await inbox()).toMatchObject([{ kind: "chunk" }]);
  });

  test("a broken chunk or bad data opens one at once. A device without a network does not", async () => {
    await browser([
      stuck({ stage: "chunk", error_class: "chunk_load", status: "error", outcome: undefined, surface: "commons", game: undefined }),
      stuck({ stage: "manifest", error_class: "bad_data", status: "error", outcome: "shelf_error", game: "_shelf" }),
      stuck({ stage: "chunk", error_class: "offline", status: "error", outcome: undefined }), load({ outcome: "session_error", status: "error", error_class: "network" }),
    ]);
    expect((await inbox()).map(({ kind }) => kind).sort()).toEqual(["chunk", "integrity"]);
  });

  test("events from people signed out are kept and counted, and never touch an issue", async () => {
    await perf.setLimits({ anonymous: { burst: 100, perMinute: 6 } });
    await browser([stuck({ trace: TRACE, photo_code: CODE }), stuck({ stage: "chunk", error_class: "chunk_load" })], "address", false);
    for (let n = 0; n < 5; n += 1) await browser([load({ outcome: "reloaded", status: "retry" })], "address", false);
    await browser(Array.from({ length: 40 }, () => load({ first_frame_ms: 20_000 })), "address", false);
    expect(await count("issues")).toBe(0);
    expect(await count("builds")).toBe(0);
    expect((await perf.code(CODE))?.events).toMatchObject([{ verified: false }]);
    expect(await perf.sql("SELECT DISTINCT app, name, verified FROM rollups_hourly")).toEqual([{ app: "_anonymous", name: "_anonymous", verified: 0 }]);

    await browser([stuck()]);
    await perf.setStatus("PERF-1", "resolved", null);
    await browser([stuck({ build: NEW })], "address", false);
    expect((await perf.issue("PERF-1"))?.issue).toMatchObject({ status: "resolved", event_count: 1 });
  });

  test("two reloads within two minutes by one player open one", async () => {
    const reload = (at: number, extra: Partial<LoadEvent> = {}) => load({ outcome: "reloaded", status: "retry", at, ...extra });
    await browser([reload(NOW - 5 * MINUTE)]);
    await browser([reload(NOW)]);
    await browser([reload(NOW - SECOND)], "bbbbbbbbbbbbbbbb");
    await browser([reload(NOW - SECOND, { game: "snack-time" })]);
    expect(await inbox()).toHaveLength(0);
    await browser([reload(NOW - 119 * SECOND)]);
    expect(await inbox()).toMatchObject([{ kind: "reload", game: "bath-time", severity: "medium" }]);
    expect((await perf.sql("SELECT SUM(rage_reloads) AS n FROM rollups_hourly"))[0].n).toBe(1);
  });

  test("three server errors on one route within ten minutes open one", async () => {
    await api([failure({ at: NOW - 30 * MINUTE }), failure({ at: NOW - 5 * MINUTE }), failure({ route: "/arcade/runs" })]);
    await api([failure({ at: NOW - 1 })]);
    expect(await inbox()).toHaveLength(0);
    await api([failure({ request_id: `cz-${TRACE}-4`, error_type: "KeyError" })], { build: NEW });
    const [issue] = await inbox();
    expect(issue).toMatchObject({ kind: "server", route: "/arcade/package", game: null, severity: "high", first_seen_sha: NEW, event_count: 1 });
    expect((await perf.code(CODE))?.events).toMatchObject([{ route: "/arcade/package", status: 500, error_type: "KeyError", trace: TRACE }]);
  });

  test("a Fridge read of more than 30 seconds opens one, and other slow requests do not", async () => {
    const slow = (route: string, ms: number) => failure({ event: "slow_request", status: 206, route, duration_ms: ms });
    await api([slow("/arcade/bo1/fridge/{area}/{rel_path:path}", 29_999), slow("/dice/history", 60_000), slow("/fridgeroom/x", 60_000)]);
    expect(await inbox()).toHaveLength(0);
    await api([slow("/arcade/bo1/fridge/{area}/{rel_path:path}", 31_000), slow("/fridge/c/{ticket}/{member_path:path}", 45_000)]);
    expect((await inbox()).map(({ kind }) => kind)).toEqual(["stall", "stall"]);
  });

  test("slow loads open one only when there are 30 to judge by, and are listed before that", async () => {
    await perf.setLimits({ verified: { burst: 100, perMinute: 30 } });
    const slow = () => load({ first_frame_ms: 14_000 });
    await browser([slow(), ...Array.from({ length: 27 }, () => load())]);
    expect(await inbox()).toHaveLength(0);
    const early = JSON.parse((await perf.snapshot()).body);
    expect(early.slow_launches).toMatchObject([{ duration_ms: 14_000 }]);
    expect(early.last_day).toMatchObject([{ name: "bath-time", launches: 28, low_sample: true, p99_ms: 15_000 }]);
    await browser([load()]);
    expect(await inbox()).toHaveLength(0);
    await browser([slow()]);
    expect(await inbox()).toMatchObject([{ kind: "slow", severity: "medium", event_count: 1 }]);
  });

  test("a fixed issue that comes back on a later build is reopened, with twice the score", async () => {
    await browser([load({ at: NOW - DAY })]);
    await browser([stuck()]);
    const before = (await inbox())[0].impact_score;
    expect((await perf.setStatus("PERF-1", "resolved", NEW))).toMatchObject({ issue: { status: "resolved", resolved_sha: NEW } });
    expect(await inbox()).toHaveLength(0);
    // A tab that was never closed still runs the broken build.
    await browser([stuck({ build: OLD })]);
    expect((await perf.issue("PERF-1"))?.issue).toMatchObject({ status: "resolved", event_count: 2, reopened_count: 0 });
    const resting = Number((await perf.issue("PERF-1"))?.issue.impact_score);
    expect(resting).toBeGreaterThan(before);
    await browser([stuck({ build: NEW })]);
    const issue = (await perf.issue("PERF-1"))?.issue;
    expect(issue).toMatchObject({
      status: "new", reopened_count: 1, impact_score: resting * 2, last_seen_sha: NEW, first_seen_sha: OLD, resolved_at: null,
      regression: { last_good: { build: OLD }, first_bad: { build: OLD } },
    });
    // The old tab again: it neither moves the last build back nor reopens anything.
    await perf.setStatus("PERF-1", "resolved", null);
    await browser([stuck({ build: OLD })]);
    expect((await perf.issue("PERF-1"))?.issue).toMatchObject({ status: "resolved", last_seen_sha: NEW, reopened_count: 1 });
  });

  test("a muted issue counts on and stays quiet", async () => {
    await browser([stuck()]);
    await perf.setStatus("PERF-1", "muted", null);
    await browser([stuck({ build: NEW })]);
    expect(await inbox()).toHaveLength(0);
    expect((await perf.issue("PERF-1"))?.issue).toMatchObject({ status: "muted", event_count: 2 });
  });

  test("made-up names cannot fill the inbox", async () => {
    await perf.setLimits({ issuesPerDay: 3 });
    await browser(Array.from({ length: 6 }, (_, n) => stuck({ game: `game-${n}` })));
    expect(await count("issues")).toBe(3);
    expect(await dropped()).toEqual({ issue_limit: 3 });
  });

  test("verify judges the last word on each launch, on that build only", async () => {
    await perf.setLimits({ verified: { burst: 200, perMinute: 30 } });
    await browser([stuck()]);
    const late = trace();
    await browser([...Array.from({ length: 30 }, () => load({ build: NEW })), stuck({ build: NEW, trace: late })]);
    expect((await perf.verify("PERF-1", NEW.slice(0, 7)))?.stats).toMatchObject({ launches: 31, sample_count: 30, stuck_count: 1, slo_met: false });
    await browser([load({ build: NEW, trace: late })]);
    expect((await perf.verify("PERF-1", NEW.slice(0, 7)))?.stats).toMatchObject({ launches: 31, sample_count: 31, sample_sufficient: true, stuck_count: 0, p99_ms: 900, slo_met: true });
    expect((await perf.verify("PERF-1", "c".repeat(7)))?.stats).toMatchObject({ launches: 0, p99_ms: null, slo_met: null });
    expect(await perf.verify("PERF-9", NEW)).toBeNull();
  });

  test("play incidents keep forensics without breaking load rollups, opening integrity issues, or failing verify", async () => {
    await browser([stuck()]);
    const goodTrace = trace();
    const playIncident = (id: string, extra: Partial<LoadEvent> = {}): LoadEvent => ({
      v: 1, id, at: NOW, trace: goodTrace, stage: "play", status: "error", error_class: "network",
      app: "commons", surface: "kids", game: "bath-time", build: NEW, play_ms: 15_000,
      error_detail: "Missing voice clip", failed_asset: "arcade/s/AbCdEf1234567890/audio/cat.mp3", ...extra,
    });
    await browser([
      load({ build: NEW, trace: goodTrace, first_frame_ms: 900 }),
      readLoadEvent(playIncident("1111111111111111", { error_class: "network" }))!,
      readLoadEvent(playIncident("2222222222222222", { error_class: "bad_data", failed_asset: "levels/stage2.json" }))!,
    ]);

    expect((await inbox()).map(({ kind }) => kind)).toEqual(["stuck"]);
    const [rollup] = await perf.sql("SELECT launches, samples, stuck, errors FROM rollups_hourly WHERE name = 'bath-time'");
    expect(rollup).toMatchObject({ launches: 2, samples: 1, stuck: 1, errors: 0 });
    expect((await perf.verify("PERF-1", NEW.slice(0, 7)))?.stats).toMatchObject({
      launches: 1, sample_count: 1, stuck_count: 0, error_count: 0, p99_ms: 900, slo_met: true,
    });
    const stored = (await perf.events(10)).events.filter(({ stage }) => stage === "play");
    expect(stored).toHaveLength(2);
    expect(stored.find(({ error_class }) => error_class === "network")?.forensics).toMatchObject({
      error_detail: "Missing voice clip", failed_asset: "arcade/s/<ticket>/audio/cat.mp3",
    });
    expect(await count("incidents")).toBe(3);
  });

  test("four distinct play incidents on one trace are stored while a duplicate event id is dropped", async () => {
    const playTrace = trace();
    const makeIncident = (id: string, error_class: LoadEvent["error_class"], error_detail: string): LoadEvent => ({
      v: 1, id, at: NOW, trace: playTrace, stage: "play", status: "error", error_class,
      app: "commons", surface: "kids", game: "bath-time", build: OLD, play_ms: 5_000, error_detail,
    });
    const four = [
      makeIncident("0000000000000001", "network", "Missing clip 1"),
      makeIncident("0000000000000002", "js_error", "TypeError: a"),
      makeIncident("0000000000000003", "gpu", "WebGL lost"),
      makeIncident("0000000000000004", "bad_data", "Corrupt json"),
    ];
    expect(await browser(four)).toEqual({ accepted: 4, dropped: 0, retryAfter: null });
    expect(await browser([four[1]])).toEqual({ accepted: 0, dropped: 1, retryAfter: null });
    expect(await count("events")).toBe(4);
    expect(await count("incidents")).toBe(4);
    expect(await dropped()).toEqual({ duplicate: 1 });
  });
});

describe("limits", () => {
  test("a player gets 20 at once and 30 a minute, someone signed out 5 and 6", async () => {
    const many = (n: number) => Array.from({ length: n }, () => load());
    expect(await browser(many(25))).toEqual({ accepted: 20, dropped: 5, retryAfter: null });
    expect(await browser(many(1))).toEqual({ accepted: 0, dropped: 1, retryAfter: 2 });
    expect((await browser(many(1), "bbbbbbbbbbbbbbbb")).accepted).toBe(1);
    expect((await browser(many(9), "address", false)).accepted).toBe(5);
    // The same text as a player and as an address are two senders.
    expect((await browser(many(9), "aaaaaaaaaaaaaaaa", false)).accepted).toBe(5);
    expect(await browser(many(1), "address", false)).toMatchObject({ accepted: 0, retryAfter: 10 });
    await perf.setClock(NOW + 10 * SECOND);
    expect((await browser(many(9))).accepted).toBe(5);
    expect((await browser(many(9), "address", false)).accepted).toBe(1);
    expect((await dropped()).rate_limited).toBeGreaterThan(20);
  });

  test("when only part of a beacon fits, the failure is what stays", async () => {
    await browser([...Array.from({ length: 24 }, () => load()), stuck()]);
    expect(await inbox()).toHaveLength(1);
  });

  test("after the day's good loads, one in ten is kept and counts for ten. Slow ones all stay", async () => {
    await perf.setLimits({ successesPerDay: 10, verified: { burst: 500, perMinute: 30 } });
    await browser(Array.from({ length: 10 }, () => load()));
    const later = Array.from({ length: 100 }, (_, n) => load({ trace: `ab${n.toString(16).padStart(14, "0")}` }));
    expect((await browser(later)).accepted).toBe(10);
    expect(await perf.sql("SELECT launches, samples FROM rollups_hourly")).toEqual([{ launches: 110, samples: 110 }]);
    expect((await browser([load({ first_frame_ms: 12_000 })])).accepted).toBe(1);
    expect(await dropped()).toEqual({ sampled: 90 });
    expect(JSON.parse((await perf.snapshot()).body).today).toMatchObject({ sampling: true, successes: 111 });
  });

  test("near the day's 40,000 writes good loads go first, then people signed out, then lesser events, then all", async () => {
    await perf.setLimits({ verified: { burst: 500, perMinute: 30 }, anonymous: { burst: 500, perMinute: 6 } });
    const at = async (writes: number) => {
      await perf.clear();
      await perf.setClock(NOW);
      await perf.sql("INSERT INTO daily_caps VALUES ('2026-12-20', ?, 0, 0, 0, '{}')", writes);
      const kept = [
        (await browser([load()])).accepted, (await browser([stuck()], "address", false)).accepted,
        (await browser([load({ outcome: "aborted", status: "loading" })])).accepted, (await browser([stuck()])).accepted,
      ];
      return { kept, dropped: await dropped() };
    };
    expect((await at(26_000)).kept).toEqual([1, 1, 1, 1]);
    expect(await at(27_000)).toEqual({ kept: [0, 1, 1, 1], dropped: { budget_success: 1 } });
    expect(await at(31_000)).toEqual({ kept: [0, 0, 1, 1], dropped: { budget_success: 1, budget_anonymous: 1 } });
    expect(await at(35_000)).toEqual({ kept: [0, 0, 0, 1], dropped: { budget_success: 1, budget_anonymous: 1, budget_notable: 1 } });
    expect(await at(38_000)).toEqual({ kept: [0, 0, 0, 0], dropped: { budget_success: 1, budget_anonymous: 1, budget_notable: 1, budget_fatal: 1 } });
  });

  test("a flood never writes more than 40,000 rows in a day, and every refusal is counted", async () => {
    await perf.setLimits({ rowWritesPerDay: 1_000, reservedWrites: 100, verified: { burst: 1e9, perMinute: 30 } });
    let sent = 0;
    let kept = 0;
    for (let n = 0; n < 60; n += 1) {
      const events = Array.from({ length: 20 }, () => stuck({ game: `game-${n % 7}` }));
      sent += events.length;
      kept += (await browser(events)).accepted;
      await perf.setClock(NOW + n * 100);
      await perf.snapshot();
    }
    const { row_writes: writes } = await today();
    expect(Number(writes)).toBeLessThanOrEqual(1_000);
    const { today: summary } = JSON.parse((await perf.snapshot()).body);
    expect(kept).toBeGreaterThan(50);
    expect(kept).toBeLessThan(sent);
    // Counted in memory at once, and on disk to within a twentieth.
    const saved = (await dropped()).budget_fatal;
    expect(saved).toBeGreaterThanOrEqual((sent - kept) * 0.95);
    expect(saved).toBeLessThanOrEqual(sent - kept);
    expect(summary.row_writes).toBeLessThanOrEqual(1_000);
  });

  test("the counts of the day are still there after the object was put to sleep, and start again at midnight", async () => {
    await browser([load()]);
    const { row_writes: before } = await today();
    await perf.forget();
    await browser([load()]);
    expect(Number((await today()).row_writes)).toBeGreaterThan(Number(before));
    await perf.setClock(Date.parse("2026-12-21T00:00:01Z"));
    await browser([load()]);
    expect(await perf.sql("SELECT day, accepted FROM daily_caps ORDER BY day")).toEqual([{ day: "2026-12-20", accepted: 2 }, { day: "2026-12-21", accepted: 1 }]);
  });

  test("the API's own losses are added up", async () => {
    await api([], { lost: 7 });
    expect(await dropped()).toEqual({ lost_by_api: 7 });
  });
});

describe("reading", () => {
  test("the summary is made at most once a minute, and only after something changed", async () => {
    await browser([load()]);
    const first = await perf.snapshot();
    expect(first.body.length).toBeLessThan(50_000);
    await browser([load()]);
    expect((await perf.snapshot()).etag).toBe(first.etag);
    await perf.setClock(NOW + 61 * SECOND);
    const second = await perf.snapshot();
    expect(second.etag).not.toBe(first.etag);
    await perf.setClock(NOW + 5 * MINUTE);
    expect(await perf.snapshot()).toEqual(second);
    await perf.forget();
    expect((await perf.snapshot()).etag).toBe(second.etag);
  });

  test("the summary has what the workbench shows", async () => {
    const summary = async () => JSON.parse((await perf.snapshot()).body);
    const thaw = (ms: number) => failure({ event: "fridge_thaw", route: "fridge thaw", status: 200, duration_ms: ms, queue_ms: 100, first_byte_ms: 200, transfer_ms: ms - 300 });
    await browser([load({ first_frame_ms: 12_000 }), load({ cache: "hit", ready_ms: 700, first_frame_ms: undefined }), stuck({ app: "arcade", surface: "bo1", game: "zombies" })]);
    await api([thaw(3000), thaw(9000), failure(), failure({ event: "slow_request", status: 200, duration_ms: 6000, route: "/trips" }), failure({ event: "shed_request", status: 503 })], { build: NEW });
    expect(await summary()).toMatchObject({
      statuses: { new: 1 }, closed: [], partial: false,
      apps: [{ app: "arcade", surface: null, name: null, stuck: 1, raw_ms: [] }, { app: "commons", surface: null, name: null, launches: 2, samples: 2, raw_ms: [12_000, 700] }],
      surfaces: [{ app: "arcade", surface: "bo1", name: null }, { app: "commons", surface: "kids", name: null, cache: { hit: 1, partial: 0, miss: 1, evicted: 0 } }],
      last_day: [{ name: "zombies" }, { name: "bath-time" }],
      api: {
        slow_request: 1, server_error: 1, shed_request: 1,
        routes: [{ route: "/arcade/package", server_error: 1, shed_request: 1, slow_request: 0 }, { route: "/trips", slow_request: 1, worst_ms: 6000 }],
      },
      fridge: { thaws: 2, phases: { queue: { p50_ms: 100 }, first_byte: { p95_ms: 200 } } },
      builds: [{ sha: NEW }, { sha: OLD, first_seen_at: new Date(NOW).toISOString() }],
    });
    await perf.setStatus("PERF-1", "muted", null);
    expect(await summary()).toMatchObject({ issues: [], closed: [{ id: "PERF-1", status: "muted" }] });
  });

  test("a game with enough loads has percentiles in the place of single times", async () => {
    await perf.setLimits({ verified: { burst: 1e6, perMinute: 30 } });
    await browser(Array.from({ length: 30 }, () => load()));
    const [game] = JSON.parse((await perf.snapshot()).body).last_day;
    expect([game.samples, game.low_sample, game.p99_ms, "raw_ms" in game]).toEqual([30, false, 1000, false]);
  });

  test("an issue counts its events by the hour, for one day", async () => {
    await browser([stuck(), stuck()]);
    await perf.setClock(NOW + 2 * 60 * MINUTE);
    await browser([stuck({ at: NOW + 2 * 60 * MINUTE })]);
    const recent = async () => (await inbox())[0].recent;
    expect([(await recent()).length, (await recent()).slice(-3)]).toEqual([24, [2, 0, 1]]);
    await perf.setClock(NOW + 25 * 60 * MINUTE);
    expect((await recent()).slice(0, 2)).toEqual([1, 0]);
  });

  test("a slow thaw is kept with its phases and never opens an issue", async () => {
    await api(Array.from({ length: 5 }, (_, n) => failure({ event: "fridge_thaw", route: "/fridge/file", status: 200, duration_ms: 90_000 + n, queue_ms: 80_000, first_byte_ms: 4.6, transfer_ms: 9000 })));
    expect(await inbox()).toEqual([]);
    expect((await perf.events(1)).events[0]).toMatchObject({ stage: "fridge_thaw", error_class: null, phases_ms: { queue: 80_000, first_byte: 5, transfer: 9000 } });
  });

  test("a code distinguishes the original navigation from the diagnostic fetch", async () => {
    await api([
      failure({ event: "launch_request", launch_step: "frame", status: 200, duration_ms: 93, first_byte_ms: 60, request_id: `cz-${TRACE}-900001` }),
      failure({ event: "launch_request", launch_step: "probe", status: 404, duration_ms: 45, request_id: `cz-${TRACE}-900002`, at: NOW + 1 }),
    ]);
    const found = await perf.code(CODE);
    expect(found?.events).toMatchObject([
      { launch_step: "probe", status: 404, error_class: "http_4xx" },
      { launch_step: "frame", status: 200, error_class: null, phases_ms: { first_byte: 60 } },
    ]);
    expect(await inbox()).toEqual([]);
  });

  test("a code finds the whole load: its report, its good end and its slow requests", async () => {
    await browser([stuck({ trace: TRACE, photo_code: CODE, connect_ms: 90, download_ms: 20_000.4 })]);
    await perf.setClock(NOW + MINUTE);
    await browser([load({ trace: TRACE, at: NOW + MINUTE, first_frame_ms: 40_000 })]);
    await api([
      failure({ event: "slow_request", status: 200, duration_ms: 4000, request_id: `cz-${TRACE}-3`, at: NOW + 2 * MINUTE }),
      failure({ event: "slow_request", status: 200, duration_ms: 4000, request_id: "cz-4f3a91cfffffffff-1" }),
    ]);
    const found = await perf.code(CODE);
    expect(found?.events.map(({ surface, outcome, request_id: id }) => [surface, outcome, id])).toEqual([["kids", "painted", null], ["kids", "stuck", null], ["api", null, `cz-${TRACE}-3`]]);
    expect(found?.events[1].stages_ms).toEqual({ connect: 90, download: 20_000 });
  });

  const FORENSICS = {
    error_detail: "TypeError: no", failed_asset: "engine/love.wasm", stack: "boot@index.html:1:2", breadcrumbs: ["+0.0s tap:bath-time", "+1.2s res-fail:engine/love.wasm"],
    device: "390x844 dpr=3 pwa=1 mem=4g conn=4g online=1",
  };

  test("a code and an issue say how the load failed. The summary and good loads do not", async () => {
    await browser([stuck({ trace: TRACE, photo_code: CODE, ...FORENSICS }), load(FORENSICS)]);
    expect((await perf.code(CODE))?.events).toMatchObject([{ forensics: FORENSICS }]);
    expect((await perf.issue("PERF-1"))?.issue.reports).toMatchObject([{ photo_code: CODE, forensics: FORENSICS }]);
    const { body } = await perf.snapshot();
    expect(JSON.parse(body).incidents).toMatchObject([{ photo_code: CODE }]);
    expect(body).not.toContain("forensics");
    expect((await perf.events(10)).events.map((event) => "forensics" in event)).toEqual([false, true]);
  });

  test("a failure with everything on it writes no more rows than a bare one", async () => {
    await browser([stuck()]);
    const bare = Number((await today()).row_writes);
    await browser([stuck()], "bbbbbbbbbbbbbbbb");
    const second = Number((await today()).row_writes) - bare;
    await browser([stuck(FORENSICS)], "cccccccccccccccc");
    expect(Number((await today()).row_writes) - bare - second).toBeLessThanOrEqual(second);
  });

  test("a game that the device closed is an issue of its own, and a miss for its build", async () => {
    await browser([load({ trace: TRACE }), load({ trace: TRACE, stage: "play", status: "error", outcome: "killed", error_class: "unknown", error_detail: "oom_or_kill", play_ms: 7_200_000, ready_ms: undefined, first_frame_ms: undefined })]);
    expect(await inbox()).toMatchObject([{ kind: "killed", stage: "play", title: "bath-time was closed by the device during play" }]);
    expect((await perf.issue("PERF-1"))?.issue.reports).toMatchObject([{ evidence: { play_ms: 7_200_000 }, forensics: { error_detail: "oom_or_kill" } }]);
  });

  test("the summary stays small in a day full of trouble", async () => {
    await perf.setLimits({ verified: { burst: 1e6, perMinute: 30 } });
    const name = (n: number) => `${"long-name-".repeat(3)}${n}`;
    await browser(Array.from({ length: 95 }, (_, n) => stuck({ game: name(n), photo_code: CODE, request_id: "x".repeat(64) })));
    await browser(Array.from({ length: 60 }, (_, n) => load({ game: name(n), first_frame_ms: 20_000, request_id: "x".repeat(64) })));
    const { body } = await perf.snapshot();
    expect(body.length).toBeLessThan(50_100);
    expect(JSON.parse(body).issues.length).toBeGreaterThan(4);
  });

  test("a day comes out as one line for each event, by the time it came in", async () => {
    await browser([load({ at: NOW - 3 * DAY }), stuck({ trace: TRACE })]);
    await perf.setClock(NOW + DAY);
    await browser([load({ at: NOW + DAY })]);
    expect(await perf.archiveCount("2026-12-20")).toBe(2);
    const { lines, rows, next } = await perf.archivePage("2026-12-20", 0);
    expect([rows, next]).toEqual([2, null]);
    const [first, second] = lines.trim().split("\n").map((line) => JSON.parse(line));
    expect(first).toMatchObject({ received_at: new Date(NOW).toISOString(), at: new Date(NOW - 3 * DAY).toISOString(), player: "aaaaaaaaaaaaaaaa", weight: 1, outcome: "painted" });
    expect(second.trace).toBe(TRACE);
  });

  test("a long day comes out in pages with nothing missing or twice", async () => {
    await perf.setLimits({ verified: { burst: 1e6, perMinute: 30 } });
    for (let n = 0; n < 5; n += 1) await browser(Array.from({ length: 450 }, () => load()));
    const traces = new Set<string>();
    let pages = 0;
    for (let after: number | null = 0; after !== null; pages += 1) {
      const page: { lines: string; next: number | null } = await perf.archivePage("2026-12-20", after);
      for (const line of page.lines.trim().split("\n")) traces.add(JSON.parse(line).trace);
      after = page.next;
    }
    expect([traces.size, pages]).toEqual([2250, 3]);
  });
});

describe("the app's own routes", () => {
  test("nobody gets in without a verified user and a role", async () => {
    const paths = ["health", "snapshot", "inbox", "events", "tail", "issues/PERF-1", `code/${CODE}`];
    for (const path of paths) {
      for (const user of [null, "", "not-a-uuid", `${USER}x`, `${USER}, ${USER}`]) {
        const response = await request(`/api/perf/${path}`, { user });
        expect([path, user, response.status]).toEqual([path, user, 401]);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      }
      for (const role of ["public", "", "admin"]) expect((await request(`/api/perf/${path}`, { role })).status).toBe(401);
    }
    expect((await request("/api/perf/issues/PERF-1/status", { method: "POST", user: null })).status).toBe(401);
  });

  test("the edge cannot reach what the ingest Worker does", async () => {
    for (const path of ["/v1/events", "/v1/inbox", "/ingest", "/api/ingest", "/api/perf/ingest", "/api/perf/archive", "/api/other", "/api/perf", "/api/perf/"]) {
      const response = await request(path, { method: "POST", body: "{}" });
      expect([path, response.status === 404 || response.status === 500]).toEqual([path, true]);
    }
    expect(await count("events")).toBe(0);
  });

  test("admin paths are not there, with or without a token", async () => {
    for (const path of ["/_admin", "/_admin/import", "/_admin/export"]) {
      for (const headers of [{}, { Authorization: "Bearer x" }, { "X-Migration-Token": "" }] as Record<string, string>[]) {
        for (const method of ["GET", "POST"]) expect((await request(path, { method, headers })).status).toBe(404);
      }
    }
  });

  test("health says who is asking", async () => {
    expect(await (await request("/health", { user: null })).json()).toEqual({ ok: true, app: "perf" });
    expect(await (await request("/api/perf/health", { role: "member" })).json()).toEqual({ status: "ok", user_id: USER, role: "member" });
  });

  test("the summary answers 304 to someone who has it", async () => {
    await browser([load()]);
    const first = await request("/api/perf/snapshot");
    const etag = first.headers.get("ETag") ?? "";
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(await first.json()).toMatchObject({ slo_ms: 10_000, last_day: [{ launches: 1 }] });
    for (const tag of [etag, `W/${etag}`, `"other", ${etag}`]) {
      const again = await request("/api/perf/snapshot", { headers: { "If-None-Match": tag } });
      expect([again.status, await again.text(), again.headers.get("ETag")]).toEqual([304, "", etag]);
    }
    expect((await request("/api/perf/snapshot", { headers: { "If-None-Match": '"other"' } })).status).toBe(200);
  });

  test("issues, codes and events can be read", async () => {
    await browser([stuck({ trace: TRACE, photo_code: CODE })]);
    expect(await (await request("/api/perf/inbox")).json()).toMatchObject({ issues: [{ id: "PERF-1" }] });
    expect(await (await request("/api/perf/issues/PERF-1")).json()).toMatchObject({ issue: { id: "PERF-1", reports: [{ trace: TRACE }] } });
    expect(await (await request(`/api/perf/code/${CODE}`)).json()).toMatchObject({ trace_prefix: "4f3a91c", events: [{ trace: TRACE }] });
    expect(await (await request("/api/perf/events")).json()).toMatchObject({ events: [{ trace: TRACE }] });
    for (const [path, status] of [["issues/PERF-2", 404], ["issues/1", 404], ["issues/PERF-1%20OR%201", 404], ["code/CZ-CJF7-A8W6", 422], ["issues", 404]] as const) {
      expect([path, (await request(`/api/perf/${path}`)).status]).toEqual([path, status]);
    }
  });

  test("a code and an issue bring how the load failed", async () => {
    await browser([stuck({ trace: TRACE, photo_code: CODE, error_detail: "TypeError: no", device: "390x844" })]);
    const forensics = { error_detail: "TypeError: no", device: "390x844" };
    expect(await (await request(`/api/perf/code/${CODE}`)).json()).toMatchObject({ events: [{ forensics }] });
    expect(await (await request("/api/perf/issues/PERF-1")).json()).toMatchObject({ issue: { reports: [{ forensics }] } });
  });

  test("a contributor can change an issue and a member cannot", async () => {
    await browser([stuck()]);
    const post = (body: unknown, extra = {}) => request("/api/perf/issues/PERF-1/status", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), role: "contributor", ...extra,
    });
    const before = await (await request("/api/perf/snapshot")).text();
    expect((await post({ status: "resolved" }, { role: "member" })).status).toBe(403);
    expect((await post({ status: "gone" })).status).toBe(422);
    expect((await post({ status: "resolved", sha: "main" })).status).toBe(422);
    expect((await post(null)).status).toBe(422);
    expect((await post({ status: "resolved", pad: "x".repeat(2000) })).status).toBe(413);
    expect((await post({ status: "resolved" }, { headers: { "Content-Type": "text/plain" } })).status).toBe(415);
    expect((await request("/api/perf/issues/PERF-1/status")).status).toBe(405);
    expect(await (await post({ status: "resolved", sha: NEW })).json()).toMatchObject({ issue: { status: "resolved", resolved_sha: NEW } });
    expect(await (await request("/api/perf/snapshot")).text()).not.toBe(before);
    expect((await request("/api/perf/issues/PERF-9/status", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"status":"new"}' })).status).toBe(404);
  });

  test("the tail sends each event as it comes, and after an hour hangs up and frees the place", async () => {
    expect((await request("/api/perf/tail")).status).toBe(426);
    const address = new URL("/api/perf/tail", await runtime.ready);
    address.protocol = "ws:";
    const socket = Reflect.construct(WebSocket, [address, { headers: { "X-Commons-App-User": USER, "X-Commons-App-Role": "member" } }]) as WebSocket;
    const next = <T>(name: "open" | "message") => new Promise<T>((resolve) => { socket.addEventListener(name, (event) => resolve(event as T), { once: true }); });
    await next("open");
    const message = next<{ data: string }>("message");
    await browser([stuck({ trace: TRACE })]);
    expect(JSON.parse((await message).data)).toMatchObject({ type: "events", events: [{ trace: TRACE, verified: true }] });
    expect(await perf.sockets()).toEqual([WebSocket.OPEN]);
    await perf.setClock(NOW + 61 * MINUTE);
    await browser([load()]);
    await expect.poll(() => socket.readyState).toBeGreaterThanOrEqual(WebSocket.CLOSING);
    expect(await perf.sockets()).toEqual([]);
  });
});
