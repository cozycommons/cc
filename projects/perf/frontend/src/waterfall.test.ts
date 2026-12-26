import { expect, test } from "vitest";
import { ago, ms, position } from "./format";
import { parseRoute, pathOf } from "./route";
import type { Shown } from "./types";
import { launchesOf } from "./waterfall";

const TRACE = "4f3a91c07be2d568";
const START = Date.parse("2026-12-20T10:00:00Z");
const event = (seconds: number, extra: Partial<Shown> = {}): Shown => ({
  at: new Date(START + seconds * 1000).toISOString(), app: "commons", surface: "kids", game: "bath-time", route: null, trace: TRACE, parent_trace: null, stage: "ready",
  status: "ready", outcome: "painted", error_class: null, duration_ms: 5000, cache: "hit", photo_code: null, request_id: null, build: null, verified: true, ...extra,
});
const request = (seconds: number, extra: Partial<Shown> = {}) => event(seconds, { surface: "api", game: null, route: "/a", stage: "slow_request", status: 200, outcome: null, duration_ms: 1000, ...extra });
const times = (events: Shown[]) => launchesOf(events)[0].spans.map(({ label, start, duration }) => [label, start, duration]);

test("stages follow each other, and what is left before the first frame is ready", () => {
  expect(times([event(5, { stages_ms: { connect: 100, download: 3000, warm: 900 } })])).toEqual([["connect", 0, 100], ["download", 100, 3000], ["warm", 3100, 900], ["ready", 4000, 1000]]);
});

test("a page that does not time its stages is one bar", () => {
  const [launch] = launchesOf([event(5)]);
  expect([launch.timed, launch.spans.map(({ label }) => label)]).toEqual([false, ["whole load"]]);
});

test("the timeline starts with whatever was first, and a request ends when it was reported", () => {
  expect(times([event(6), request(1.5), request(4, { duration_ms: 2500 })])).toEqual([["whole load", 500, 5000], ["/a", 0, 1000], ["/a", 1000, 2500]]);
});

test("a request from long after does not flatten the timeline", () => {
  const [launch] = launchesOf([event(5), request(4), request(600)]);
  expect([launch.length, launch.spans.length, launch.apart.length]).toEqual([5000, 2, 1]);
});

test("loads that share the start of their trace are apart, newest first", () => {
  expect(launchesOf([event(5), event(90, { trace: "4f3a91cffffffff0" })]).map(({ trace }) => trace)).toEqual(["4f3a91cffffffff0", TRACE]);
  expect(launchesOf([event(5, { trace: null })])).toEqual([]);
});

test("only the API saw it", () => {
  const [launch] = launchesOf([request(5, { status: 502 })]);
  expect([launch.report, launch.spans[0].failed, launch.spans[0].note]).toEqual([null, true, "502"]);
});

test("times read well at every size", () => {
  expect([ms(null), ms(12.4), ms(999), ms(1000), ms(2345), ms(21_400), ms(60_000), ms(83_000)]).toEqual(["none", "12 ms", "999 ms", "1 s", "2.35 s", "21.4 s", "1 min", "1 min 23 s"]);
  expect([position(1), position(100), position(60_000), position(9e9)]).toEqual([0, 0, 100, 100]);
  expect(["2026-12-20T09:59:30Z", "2026-12-20T09:30:00Z", "2026-12-20T01:00:00Z", "2026-12-10T10:00:00Z"].map((at) => ago(at, START))).toEqual(["30s ago", "30m ago", "9h ago", "10d ago"]);
});

test("each place has one address", () => {
  for (const path of ["/", "/issues/PERF-12", "/codes", "/codes/CZ-CJF7-A8W5", "/slos", "/fridge"]) expect(pathOf(parseRoute(path))).toBe(path);
  expect(parseRoute("/issues/<x>")).toEqual({ view: "inbox", id: null });
  expect(parseRoute("/nothing")).toEqual({ view: "inbox", id: null });
});
