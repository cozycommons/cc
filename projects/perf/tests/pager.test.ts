import { Miniflare, type ReplaceWorkersTypes } from "miniflare";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { LoadEvent } from "../src/contract";
import type { PerfDO } from "./fixture";
import { CODE, NOW, OLD, perfWorker, trace } from "./runtime";

const MINUTE = 60_000;
const NTFY = "https://ntfy.sh/";
const FIXER = "https://fixer.test/hook";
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
  await send([stuck()], player);
  const { posts: [page] } = await ring();
  expect(page).toMatchObject({ url: NTFY, body: { topic: "topic", title: "snow-friends did not open", priority: 4 } });
  expect(page.body.message).toContain(CODE);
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
  await send([stuck()]);
  expect(titles(await ring(12 * MINUTE))).toEqual(["snow-friends did not open"]);
});

test("a page that could not be sent is tried until it is, and survives a restart", async () => {
  await perf.setPager({ NTFY_TOPIC: "topic" }, true);
  await send([stuck()]);
  expect(await ring()).toMatchObject({ posts: [{}], wake: NOW + MINUTE / 2 });
  await perf.forget();
  expect(await ring(MINUTE / 2)).toMatchObject({ posts: [{}], wake: NOW + 1.5 * MINUTE });
  await perf.setPager({ NTFY_TOPIC: "topic" });
  expect(titles(await ring(1.5 * MINUTE))).toEqual(["snow-friends did not open"]);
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

test("one failure, or any number from people signed out, never calls the fixer", async () => {
  await send([stuck()]);
  await send([stuck({ game: "a" }), stuck({ game: "b" }), stuck({ game: "c" }), stuck({ game: "d" })], null);
  expect(titles(await ring())).not.toContain(FIXER);
});

test("the fixer is called at most three times a day", async () => {
  let calls = 0;
  for (let n = 0; n < 5; n += 1) {
    await perf.setClock(NOW + n * 60 * MINUTE);
    await send([stuck()]);
    await send([stuck()], "bbbbbbbbbbbbbbbb");
    calls += titles(await ring(n * 60 * MINUTE)).filter((title) => title === FIXER).length;
    await ring((n * 60 + 11) * MINUTE);
  }
  expect(calls).toBe(3);
});
