import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App";
import type { Issue, IssueDetail, Shown, Snapshot, Target } from "./types";

const NOW = Date.parse("2026-12-20T10:30:00Z");
const [OLD, NEW] = ["a".repeat(40), "b".repeat(40)];
const TRACE = "4f3a91c07be2d568";
const CODE = "CZ-CJF7-A8W5";
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString();

const event = (extra: Partial<Shown> = {}): Shown => ({
  at: at(60), app: "commons", surface: "kids", game: "truck-wash", route: null, trace: TRACE, parent_trace: null, stage: "download", status: "stuck", outcome: "stuck",
  error_class: "stalled", duration_ms: null, cache: "miss", photo_code: CODE, request_id: `cz-${TRACE}-2`, build: NEW, verified: true,
  stages_ms: { connect: 90, auth: 160, manifest: 420, download: 12_000 }, ...extra,
});
const thaw = event({
  app: "commons-api", surface: "api", game: null, route: "/fridge/arcade/kids", stage: "fridge_thaw", status: 200, outcome: null, error_class: null, duration_ms: 9000,
  photo_code: null, stages_ms: undefined, phases_ms: { queue: 2000, first_byte: 3000, transfer: 4000 },
});
const issue = (n: number, extra: Partial<Issue> = {}): Issue => ({
  id: `PERF-${n}`, kind: "stuck", severity: "high", status: "new", title: `game-${n} got stuck in download`, app: "commons", surface: "kids", game: `game-${n}`, route: null,
  stage: "download", error_class: "stalled", first_seen_at: at(9000), last_seen_at: at(60), first_seen_sha: OLD, last_seen_sha: NEW, reopened_count: 0, event_count: 5,
  impact_score: 100 - n, affected: 4, recent: Array.from({ length: 24 }, (_, hour) => (hour === 20 ? 5 : 0)), ...extra,
});
const detailOf = (each: Issue): IssueDetail => ({
  ...each, resolved_at: null, resolved_sha: null, regression: null, request_ids: [`cz-${TRACE}-2`], photo_codes: [CODE], reports: [event()],
});
const target = (extra: Partial<Target>): Target => ({
  app: "commons", surface: "kids", name: "game", launches: 50, samples: 44, low_sample: false, p50_ms: 2000, p95_ms: 5000, p99_ms: 15_000, stuck: 1, errors: 2, reloads: 4, rage_reloads: 1,
  cache: { hit: 20, partial: 10, miss: 12, evicted: 2 }, ...extra,
});

function summary(): Snapshot {
  const { app: _app, surface: _surface, name: _name, ...numbers } = target({});
  return {
    built_at: at(30), slo_ms: 10_000,
    today: { day: "2026-12-20", row_writes: 29_000, row_write_limit: 40_000, accepted: 900, successes: 700, sampling: false, dropped: { rate_limited: 7, sampled: 12 } },
    statuses: { new: 3, resolved: 1 }, issues: [issue(1, { reopened_count: 1, severity: "critical" }), issue(2), issue(3)], closed: [issue(4, { status: "resolved" })],
    apps: [target({ surface: null, name: null })], surfaces: [target({ name: null })],
    last_day: [target({ name: "bath-time" }), target({ name: "truck-wash", samples: 3, low_sample: true, raw_ms: [900, 4000, 12_000] })],
    hours: [{ at: "2026-12-20T09:00:00.000Z", ...numbers }], anonymous_last_day: { ...numbers, launches: 0 }, slow_launches: [], incidents: [event()],
    api: { slow_request: 2, server_error: 1, shed_request: 0, routes: [] },
    fridge: { thaws: 2, total: { p50_ms: 9000, p95_ms: 12_000 }, phases: { queue: { p50_ms: 1000, p95_ms: 2000 }, first_byte: { p50_ms: 3000, p95_ms: 4000 }, transfer: { p50_ms: 5000, p95_ms: 6000 } } },
    partial: false, builds: [{ sha: NEW, first_seen_at: at(4000) }],
  };
}

class Socket {
  static all: Socket[] = [];
  onopen?: () => void;
  onmessage?: (message: { data: string }) => void;
  onclose?: (event: { code: number }) => void;
  closed = false;
  constructor(readonly url: string) { Socket.all.push(this); }
  close() { this.closed = true; }
}

let role = "owner";
let offline = false;
let saving: Promise<void> | null = null;
let data: Snapshot;
let old: Issue[] = [];
let codeEvents: Shown[] | null = null;
let calls: { path: string; method: string; tag: string | null; body: unknown }[] = [];
let copied: string[] = [];
let root: Root;
let host: HTMLElement;
let hidden = false;

const answer = (body: unknown, headers = {}) => Response.json(body, { headers });

async function serve(input: string, init: RequestInit = {}) {
  const [path, method] = [String(input), init.method ?? "GET"];
  calls.push({ path, method, tag: new Headers(init.headers).get("If-None-Match"), body: init.body ? JSON.parse(String(init.body)) : null });
  if (offline) throw new TypeError("Failed to fetch");
  if (path === "/api/perf/health") return answer({ status: "ok", role });
  if (path === "/api/perf/snapshot") {
    return new Headers(init.headers).get("If-None-Match") === '"one"' ? new Response(null, { status: 304, headers: { ETag: '"one"' } }) : answer(data, { ETag: '"one"' });
  }
  if (path === "/api/perf/events") return answer({ events: [] });
  if (path === `/api/perf/code/${CODE}`) return answer({ photo_code: CODE, stage: "download", error_class: "stalled", trace_prefix: TRACE.slice(0, 7), events: codeEvents ?? [event(), thaw] });
  const id = /issues\/(PERF-\d+)/.exec(path)?.[1];
  const found = [...data.issues, ...data.closed, ...old].find((each) => each.id === id);
  if (!found) return new Response("{}", { status: 404 });
  if (method === "POST") await saving;
  if (method === "POST") found.status = JSON.parse(String(init.body)).status;
  return answer({ issue: detailOf(found) });
}

const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const find = (selector: string) => {
  const found = host.ownerDocument.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`No ${selector} in ${host.innerText || host.textContent}`);
  return found;
};
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const buttonOf = (label: string) => {
  const found = all("button").find((each) => each.textContent?.trim().startsWith(label));
  if (!found) throw new Error(`No button ${label}`);
  return found;
};
const press = async (key: string, extra: KeyboardEventInit = {}, on: Element = document.body) => {
  await act(async () => { on.dispatchEvent(new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, bubbles: true, cancelable: true, ...extra })); });
  await wait(200);
};
const click = async (element: HTMLElement) => { await act(async () => element.click()); await wait(200); };
const type = async (element: HTMLElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
  });
  await wait(200);
};
const setHidden = async (next: boolean) => {
  hidden = next;
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
};
async function open(path = "/") {
  history.replaceState(null, "", path);
  await act(async () => { root.render(<App />); });
  await wait(200);
}
const text = (selector: string) => find(selector).textContent ?? "";
const current = () => all(".issue[aria-current=true]").map((each) => /PERF-\d+/.exec(each.textContent ?? "")?.[0]);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", serve);
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(HTMLElement.prototype, { showPopover() {}, hidePopover() {}, getAnimations: () => [], scrollIntoView() {}, checkVisibility: () => true });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  [saving, old, codeEvents] = [null, [], null];
  [role, offline, hidden, data, calls, copied, Socket.all] = ["owner", false, false, summary(), [], [], []];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const posts = () => calls.filter(({ method }) => method === "POST").map(({ path, body }) => [path, body]);

test("the inbox lists issues by impact, with severity, regression, builds, users and the last day", async () => {
  await open();
  expect(all(".issue").map((each) => /PERF-\d+/.exec(each.textContent ?? "")?.[0])).toEqual(["PERF-1", "PERF-2", "PERF-3"]);
  const [first, second] = all(".issue").map(({ textContent }) => textContent);
  expect(first).toMatch(/critical.*REGRESSED.*aaaaaaa to bbbbbbb.*4users99impact/);
  expect(second).not.toContain("REGRESSED");
  expect(all(".issue .spark")[0].getAttribute("aria-label")).toBe("5 events in the last 24 hours, at most 5 in an hour");
  expect(text(".badge")).toBe("3");
});

test("J and K move, R copies the repro, Escape closes", async () => {
  await open();
  await press("j");
  expect([current(), location.pathname]).toEqual([["PERF-1"], "/issues/PERF-1"]);
  await press("j");
  await press("j");
  await press("j");
  expect(current()).toEqual(["PERF-3"]);
  await press("k");
  expect(current()).toEqual(["PERF-2"]);
  await press("r");
  expect(copied).toEqual(["cozy perf repro PERF-2"]);
  await press("Escape");
  expect([current(), location.pathname]).toEqual([[], "/"]);
});

test("moving fast through the list asks only for the issue it stops at", async () => {
  await open();
  await act(async () => { for (let times = 0; times < 1; times += 1) document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true })); });
  await wait(50);
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true })); });
  await wait(300);
  expect(calls.filter(({ path }) => path.includes("/issues/")).map(({ path }) => path)).toEqual(["/api/perf/issues/PERF-2"]);
});

test("E resolves, the issue stays until you move on, and Undo puts it back", async () => {
  await open();
  await press("j");
  await press("e");
  expect(posts()).toEqual([["/api/perf/issues/PERF-1/status", { status: "resolved" }]]);
  expect([current(), text(".evidence .chip[data-status]"), text(".badge")]).toEqual([["PERF-1"], "resolved", "2"]);
  await click(buttonOf("Undo"));
  expect(posts().at(-1)).toEqual(["/api/perf/issues/PERF-1/status", { status: "new" }]);
  expect(text(".badge")).toBe("3");
  await press("m");
  await press("j");
  expect(posts().at(-1)).toEqual(["/api/perf/issues/PERF-1/status", { status: "muted" }]);
  expect(all(".issue").map((each) => /PERF-\d+/.exec(each.textContent ?? "")?.[0])).toEqual(["PERF-2", "PERF-3"]);
});

test("a save that answers after you moved on leaves the next issue alone", async () => {
  await open("/issues/PERF-1");
  let answerNow = () => {};
  saving = new Promise((done) => { answerNow = done; });
  await press("e");
  await press("j");
  await act(async () => answerNow());
  await wait(200);
  expect(current()).toEqual(["PERF-2"]);
  expect(text(".evidence")).toContain("Sample traces");
});

test("an old issue that is not in the summary follows its status too", async () => {
  old = [issue(77)];
  await open("/issues/PERF-77");
  await press("e");
  expect(text(".evidence .chip[data-status]")).toBe("resolved");
  await click(buttonOf("Undo"));
  expect(text(".evidence .chip[data-status]")).toBe("new");
});

test("keys do nothing with a modifier or inside a field", async () => {
  await open("/issues/PERF-1");
  await press("e", { ctrlKey: true });
  await press("e", {}, host.appendChild(document.createElement("input")));
  expect(posts()).toEqual([]);
});

test("the inspector has the evidence, both commands and the buttons for its status", async () => {
  await open("/issues/PERF-1");
  const shown = text(".inspector");
  for (const wanted of ["cozy perf repro PERF-1", `cozy perf verify PERF-1 --sha ${NEW.slice(0, 12)}`, `cz-${TRACE}-2`, CODE, "4 users, 5 events"]) expect(shown).toContain(wanted);
  expect(all(".actions button").map(({ textContent }) => textContent)).toEqual(["ResolveE", "MuteM", "Needs human"]);
  await click(buttonOf("Needs human"));
  expect(posts()).toEqual([["/api/perf/issues/PERF-1/status", { status: "needs_human" }]]);
  await click(all(".command button")[1]);
  expect(copied).toEqual([`cozy perf verify PERF-1 --sha ${NEW.slice(0, 12)}`]);
});

test("a resolved issue can only be reopened", async () => {
  await open("/issues/PERF-4");
  expect(all(".actions button").map(({ textContent }) => textContent)).toEqual(["Reopen"]);
  await click(buttonOf("Reopen"));
  expect(posts()).toEqual([["/api/perf/issues/PERF-4/status", { status: "new" }]]);
  expect(text(".badge")).toBe("4");
});

test("a member can read an issue and change nothing", async () => {
  role = "member";
  await open("/issues/PERF-1");
  await press("e");
  expect([all(".actions").length, posts(), text(".notice")]).toEqual([0, [], "A contributor or owner can change an issue. You can read it."]);
});

test("a change that fails is said, and nothing moves", async () => {
  await open("/issues/PERF-1");
  offline = true;
  await press("e");
  expect(text(".notice")).toBe("PERF-1 was not changed. Check your connection.");
  expect([text(".evidence .chip[data-status]"), text(".badge")]).toEqual(["new", "3"]);
});

test("a code is read offline, before any answer", async () => {
  await open("/codes");
  offline = true;
  await type(find(".code-field input"), "cz cjf7 a8w5");
  expect(text(".code-says")).toContain("stalled while it was downloading");
  expect(text(".code-says")).toContain("4f3a91c");
  expect(text(".codes")).toContain("What the code says is still right.");
  expect(text(".command")).toContain(`cozy perf repro ${CODE}`);
});

test("a code shows how the load failed, and only the part that is known", async () => {
  const forensics = {
    error_detail: "TypeError: no", failed_asset: "engine/love.wasm", stack: "boot@index.html:1:2", breadcrumbs: ["+0.0s tap:truck-wash", "+4.8s res-fail:engine/love.wasm"],
    device: "390x844 dpr=3 pwa=1 mem=4g conn=4g online=1",
  };
  codeEvents = [event({ forensics })];
  await open(`/codes/${CODE}`);
  const crash = () => host.querySelector<HTMLElement>("[aria-label='Crash details']");
  expect(crash()?.textContent).toContain("TypeError: no");
  expect(crash()?.querySelector("pre")?.textContent).toBe("boot@index.html:1:2");
  expect([...crash()?.querySelectorAll(".crumbs li") ?? []].map((line) => [line.querySelector("time")?.textContent, line.querySelector("span")?.textContent, line.hasAttribute("data-bad")])).toEqual([
    ["+0.0s", "tap:truck-wash", false], ["+4.8s", "res-fail:engine/love.wasm", true],
  ]);
  await act(async () => root.render(null));
  codeEvents = [event({ stage: "play", outcome: "killed", status: "error", error_class: "unknown", photo_code: null, evidence: { play_ms: 65_000 } })];
  await open(`/codes/${CODE}`);
  expect(crash()?.textContent).toMatch(/Played for1 min 5 s/);
  expect(crash()?.querySelector("pre, .crumbs")).toBeNull();
  await act(async () => root.render(null));
  codeEvents = null;
  await open(`/codes/${CODE}`);
  expect([host.querySelector(".launch") !== null, crash()]).toEqual([true, null]);
});

test("a typo gives suggestions, and a click on one draws the waterfall", async () => {
  await open("/codes");
  await type(find(".code-field input"), "CZ-CJF7-A8WS");
  expect(text(".code-says")).toContain("One character is wrong. Did they mean:");
  expect(calls.some(({ path }) => path.includes("/code/"))).toBe(false);
  await click(buttonOf(CODE));
  expect(location.pathname).toBe(`/codes/${CODE}`);
  const rows = all(".launch [data-slot=waterfall-row]").map(({ textContent }) => textContent);
  expect(rows).toEqual(["connect90 ms", "auth160 ms", "manifest420 ms", "download12 s", "/fridge/arcade/kids9 s", "queue2 s", "first byte3 s", "transfer4 s"]);
  expect(text(".launch header")).toMatch(/truck-wash.*cache miss.*build bbbbbbb/);
  expect(all("[data-failed]").map(({ textContent }) => textContent)).toEqual(["download12 s"]);
});

test("few samples show each launch, and enough of them a p99 bar", async () => {
  await open("/slos");
  const [many, few] = all(".slo");
  expect([many.querySelectorAll("[data-testid=p99-bar]").length, many.querySelectorAll(".dot").length]).toEqual([1, 0]);
  expect(many.textContent).toMatch(/Over target.*p99≤ 15 s.*n=44/);
  expect([few.querySelectorAll("[data-testid=p99-bar]").length, few.querySelectorAll(".dot").length, few.querySelectorAll(".dot[data-over]").length]).toEqual([0, 3, 1]);
  expect(few.textContent).toMatch(/Too few loads.*needs 30.*n=3.*< 30 samples, showing raw launches/);
  expect([...many.querySelectorAll(".funnel li")].map(({ textContent }) => textContent)).toEqual(["Launches50", "Completed44", "Reloaded4", "Rage-reloaded1", "Stuck or failed3"]);
  expect(text(".budget")).toMatch(/29,000 \/ 40,000.*sampled 1 in 10.*12.*too many7/);
  expect(find("[role=meter]").dataset.level).toBe("warning");
});

test("Cmd-K takes a code to its waterfall, and a number to its issue", async () => {
  await open("/slos");
  const palette = async (value: string) => {
    await press("k", { metaKey: /Mac/.test(navigator.platform), ctrlKey: !/Mac/.test(navigator.platform) });
    await type(find(".palette input"), value);
    await press("Enter", { code: "Enter" }, find(".palette input"));
  };
  await palette(CODE);
  expect(location.pathname).toBe(`/codes/${CODE}`);
  expect(all(".launch").length).toBe(1);
  await palette("perf-2");
  expect([location.pathname, current()]).toEqual(["/issues/PERF-2", ["PERF-2"]]);
});

test("Cmd-K offers the nearest codes for a typo", async () => {
  await open();
  await click(find(".search"));
  await type(find(".palette input"), "CZ-CJF7-A8WS");
  const options = all(".palette [data-slot=command-item]").map(({ textContent }) => textContent);
  expect(options).toContain(`${CODE}Open the load`);
  expect(options.every((each) => each?.startsWith("CZ-"))).toBe(true);
});

test("a code pasted anywhere opens its load", async () => {
  await open();
  const paste = Object.assign(new Event("paste", { bubbles: true }), { clipboardData: { getData: () => `it says ${CODE} on the screen` } });
  await act(async () => { document.body.dispatchEvent(paste); });
  expect(location.pathname).toBe(`/codes/${CODE}`);
});

test("the tail closes while the page is hidden or paused, and opens again after", async () => {
  await open("/fridge");
  const [first] = Socket.all;
  expect(first.url).toMatch(/^ws:.*\/api\/perf\/tail$/);
  await act(async () => first.onopen?.());
  expect(text(".panel .live")).toBe("Live");
  const live = event({ surface: "api", route: "/live", stage: "slow_request", at: at(0) });
  await act(async () => first.onmessage?.({ data: JSON.stringify({ type: "events", events: [live] }) }));
  expect(text(".tail")).toContain("/live");
  expect(all(".counts b").map(({ textContent }) => textContent)).toEqual(["3", "1", "0"]);

  await setHidden(true);
  expect([first.closed, text(".panel .live")]).toEqual([true, "Paused while hidden"]);
  await wait(300_000);
  expect(Socket.all.length).toBe(1);
  await setHidden(false);
  expect(Socket.all.length).toBe(2);
  await act(async () => Socket.all[1].onopen?.());
  await click(buttonOf("Pause"));
  expect([Socket.all[1].closed, text(".panel .live")]).toEqual([true, "Paused"]);
  await setHidden(true);
  await setHidden(false);
  expect(Socket.all.length).toBe(2);
  await click(buttonOf("Resume"));
  expect(Socket.all.length).toBe(3);
});

test("a lost tail comes back after a longer wait each time, and at once when the server asks for it", async () => {
  await open();
  const last = () => Socket.all[Socket.all.length - 1];
  const lose = (code: number) => act(async () => last().onclose?.({ code }));
  await lose(1006);
  await wait(1900);
  expect(Socket.all.length).toBe(1);
  await wait(200);
  expect(Socket.all.length).toBe(2);
  await lose(1006);
  await wait(3900);
  expect(Socket.all.length).toBe(2);
  await wait(200);
  await act(async () => last().onopen?.());
  await lose(4000);
  await wait(1);
  expect(Socket.all.length).toBe(4);
});

test("the summary is asked for once a minute with its tag, and never while hidden", async () => {
  await open();
  const asked = () => calls.filter(({ path }) => path === "/api/perf/snapshot").map(({ tag }) => tag);
  await wait(59_000);
  expect(asked()).toEqual([null]);
  await wait(1100);
  expect(asked()).toEqual([null, '"one"']);
  expect(all(".issue").length).toBe(3);
  await setHidden(true);
  await wait(600_000);
  expect(asked().length).toBe(2);
  await setHidden(false);
  await wait(10);
  expect(asked().length).toBe(3);
});

test("when Perf cannot be reached, the last summary stays and a line says so", async () => {
  await open();
  offline = true;
  await wait(60_000);
  expect(text(".banner")).toBe("Perf cannot be reached. Check your connection. This is the last summary that came in.");
  expect(all(".issue").length).toBe(3);
});
