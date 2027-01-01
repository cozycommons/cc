import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { runColdLoad } from "../scripts/cold-load.ts";
import { bundleWorker, sproutWorker } from "./runtime";

const TESTER = "10000000-0000-4000-8000-0000000000e1";
const FRIEND = "10000000-0000-4000-8000-0000000000e2";
const RESET = "/api/sprout/test/reset";
const marked = { "X-Commons-App-Test-Account": "1" };
const page = '<link href="/assets/app-12345678.css"><script src="/assets/app-12345678.js"></script>';

let runtime: Miniflare;
let broken: Record<string, () => Response>;

beforeAll(async () => {
  runtime = new Miniflare({ cf: false, workers: [sproutWorker(await bundleWorker("src/worker.ts"), {})] });
  await runtime.ready;
}, 30_000);
afterAll(() => runtime?.dispose());
beforeEach(() => { broken = {}; });

const send = async (path: string, user: string | null, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
  const headers = { ...init.headers, ...(user ? { "X-Commons-App-User": user } : {}) };
  const answer = await runtime.dispatchFetch(`https://sprout.test${path}`, { method: init.method, headers, body: init.body });
  return new Response(await answer.text(), { status: answer.status, headers: Object.fromEntries(answer.headers) });
};
const totalCards = async (user: string) =>
  ((await (await send("/api/sprout/state", user)).json()) as { stats: { total_cards: number } }).stats.total_cards;
const addCard = (user: string) =>
  send("/api/sprout/cards", user, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"canto_trad":"早晨","english":"Synthetic"}' });

/** Stands in for the edge, the Apps manager and the static files. The API is the real Worker. */
async function edge(url: string, init: RequestInit): Promise<Response> {
  const { pathname } = new URL(url);
  const headers = new Headers(init.headers);
  if (broken[pathname]) return broken[pathname]();
  if (pathname === "/_commons/tester-login") {
    expect(init.body).toBe("code=one-use-code");
    return Response.json({ ok: true }, { headers: { "Set-Cookie": "__Host-commons-session=key; Path=/; Secure" } });
  }
  if (pathname === "/_commons/fridge/library") return Response.json({ items: [] });
  if (pathname === "/") return new Response(page, { headers: { "Cache-Control": "private, no-store" } });
  if (pathname.startsWith("/assets/")) return new Response("file", { headers: { "Cache-Control": "public, max-age=31536000, immutable" } });
  const user = headers.get("Cookie") === "__Host-commons-session=key" ? TESTER : null;
  return send(pathname, user, {
    method: init.method,
    headers: { ...(user ? marked : {}), "Content-Type": "application/json" },
    body: init.body as string | undefined,
  });
}
const run = () => runColdLoad("https://sprout.test/_commons/tester-login#code=one-use-code", 2, edge);

test("a first and a return visit pass, and the return visit reuses the kept files", async () => {
  await addCard(TESTER);
  const report = await run();
  expect(report).toMatchObject({ verdict: "PASS", failed: [], cold: { requests: 5 }, warm: { requests: 3 } });
  expect(report.cold.boot_bytes).toBeLessThan(40_000);
  expect(JSON.stringify(report)).not.toMatch(/one-use-code|session=key/);
  expect(await totalCards(TESTER)).toBe(0);
});

test.each([
  ["no-5xx", "/_commons/fridge/library", () => new Response("Busy", { status: 503 })],
  ["no-unexpected-4xx", "/_commons/fridge/library", () => new Response("", { status: 403 })],
  ["boot-size", "/api/sprout/state", () => Response.json({ prefs: {}, stats: {}, filler: "x".repeat(40_000) })],
  ["a-change-shows-at-once", "/api/sprout/state", () => Response.json({ prefs: { bridge_visible: true }, stats: { total_cards: 0 } })],
  ["page-is-not-kept", "/", () => new Response(page, { headers: { "Cache-Control": "public, max-age=600" } })],
])("reports %s when %s misbehaves", async (name, path, answer) => {
  broken[path] = answer;
  const report = await run();
  expect(report.verdict).toBe("FAIL");
  expect(report.checks).toContainEqual({ name, ok: false });
});

test("reset refuses everyone the manager did not mark, and deletes nothing", async () => {
  await addCard(FRIEND);
  const post = (headers: Record<string, string>, user: string | null = FRIEND) => send(RESET, user, { method: "POST", headers });
  for (const value of ["", "0", "true", "1, 1"]) expect((await post({ "X-Commons-App-Test-Account": value })).status).toBe(403);
  expect((await post({})).status).toBe(403);
  expect((await post({ "X-Commons-App-Role": "owner" })).status).toBe(403);
  expect((await post({ ...marked, "X-Commons-App-Caller": "mcp" })).status).toBe(403);
  expect((await post(marked, null)).status).toBe(401);
  expect((await send(RESET, FRIEND, { headers: marked })).status).toBe(405);
  expect(await totalCards(FRIEND)).toBe(1);
});

test("reset empties only the caller, and gives up their family seat", async () => {
  const json = { "Content-Type": "application/json" };
  const created = await send("/api/sprout/tables", TESTER, {
    method: "POST", headers: json, body: JSON.stringify({ name: "Sunday", tz: "UTC", displayName: "Me", avatarId: "red-panda" }),
  });
  const { id } = (await created.json()) as { id: string };
  expect((await send(`/api/sprout/tables/${id}`, TESTER)).status).toBe(200);
  await addCard(TESTER);
  await addCard(FRIEND);
  const before = await totalCards(FRIEND);
  expect((await send(RESET, TESTER, { method: "POST", headers: marked })).status).toBe(200);
  expect(await totalCards(TESTER)).toBe(0);
  expect((await send(`/api/sprout/tables/${id}`, TESTER)).status).toBe(403);
  expect(await totalCards(FRIEND)).toBe(before);
});
