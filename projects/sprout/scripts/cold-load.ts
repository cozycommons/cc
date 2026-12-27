// Signs in as a test account, empties its Sprout data, then times a first visit and a return visit.
// The sign-in link is a password. It is read from cozy-tester.py and never printed.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const BOOT_BYTES = 40_000;
const REQUEST_MS = 20_000;
const STATE = "/api/sprout/state";
const LIBRARY = "/_commons/fridge/library";
const RESET = "/api/sprout/test/reset";

interface Hit { method: string; path: string; status: number; ms: number; bytes: number }
interface Visit { ms: number; html_ms: number; state_ms: number; library_ms: number; boot_bytes: number; requests: number }
interface Check { name: string; ok: boolean; detail?: unknown }
type Send = (url: string, init: RequestInit) => Promise<Response>;

export async function runColdLoad(link: string, runs: number, send: Send = fetch) {
  const { origin, hash, protocol, hostname } = new URL(link);
  if (protocol !== "https:" && hostname !== "127.0.0.1" && hostname !== "localhost") throw new Error("The app must use https");
  const hits: Hit[] = [];
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail?: unknown) => void checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  let cookie = "";

  async function ask(path: string, expected: number[], init: RequestInit = {}, signedIn = true) {
    const headers = new Headers({ Origin: origin, ...Object.fromEntries(new Headers(init.headers)) });
    if (signedIn && cookie) headers.set("Cookie", cookie);
    const method = init.method ?? "GET";
    const started = performance.now();
    const response = await send(origin + path, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(REQUEST_MS) });
    const body = await response.text();
    const hit = { method, path, status: response.status, ms: Math.round(performance.now() - started), bytes: new TextEncoder().encode(body).length };
    hits.push(hit);
    if (!expected.includes(hit.status)) check("expected-status", false, hit);
    return { ...hit, body, headers: response.headers };
  }
  const read = (body: string) => JSON.parse(body) as { prefs: { bridge_visible: boolean }; stats: { total_cards: number } };
  const isNew = (body: string) => read(body).prefs.bridge_visible && read(body).stats.total_cards === 0;

  const signIn = await ask("/_commons/tester-login", [200], {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: new URLSearchParams(hash.slice(1)).get("code") ?? "" }).toString(),
  });
  cookie = signIn.headers.getSetCookie().find((entry) => entry.startsWith("__Host-commons-session="))?.split(";")[0] ?? "";
  if (!cookie) throw new Error(`The test account could not sign in (${signIn.status})`);

  const kept = new Set<string>();
  async function visit(): Promise<Visit & { state: string }> {
    const started = performance.now();
    const before = hits.length;
    const page = await ask("/", [200]);
    check("page-is-not-kept", !/immutable|max-age=[1-9]/.test(page.headers.get("Cache-Control") ?? ""), page.headers.get("Cache-Control"));
    const files = [...new Set([...page.body.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(([, path]) => path))];
    const [state, library] = await Promise.all([
      ask(STATE, [200]),
      ask(LIBRARY, [200, 404]),
      ...files.filter((path) => !kept.has(path)).map(async (path) => {
        const file = await ask(path, [200]);
        if (file.headers.get("Cache-Control")?.includes("immutable")) kept.add(path);
      }),
    ]);
    check("state-is-not-kept", /no-store/.test(state.headers.get("Cache-Control") ?? ""), state.headers.get("Cache-Control"));
    check("boot-size", state.bytes < BOOT_BYTES, { bytes: state.bytes, limit: BOOT_BYTES });
    return {
      ms: Math.round(performance.now() - started), html_ms: page.ms, state_ms: state.ms, library_ms: library.ms,
      boot_bytes: state.bytes, requests: hits.length - before, state: state.body,
    };
  }

  const visits: { cold: Visit[]; warm: Visit[] } = { cold: [], warm: [] };
  const change = (path: string, method: string, body: object, expected: number) =>
    ask(path, [expected], { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  for (let run = 0; run < runs; run += 1) {
    kept.clear();
    if ((await ask(RESET, [200], { method: "POST" })).status !== 200) throw new Error("The test account could not be reset");
    const { state: first, ...cold } = await visit();
    check("reset-starts-over", isNew(first));
    await change("/api/sprout/prefs", "PATCH", { bridge_visible: false }, 200);
    await change("/api/sprout/cards", "POST", { canto_trad: "早晨", english: "Synthetic card" }, 201);
    const { state: second, ...warm } = await visit();
    check("a-change-shows-at-once", !read(second).prefs.bridge_visible && read(second).stats.total_cards === 1);
    visits.cold.push(cold);
    visits.warm.push(warm);
  }
  await ask(RESET, [200], { method: "POST" });
  await ask(STATE, [401], {}, false);
  await ask(RESET, [401], { method: "POST" }, false);

  check("no-5xx", hits.every(({ status }) => status < 500));
  check("no-unexpected-4xx", !checks.some(({ name, detail }) => name === "expected-status" && (detail as Hit).status < 500));
  const median = (list: Visit[]) => [...list].sort((a, b) => a.ms - b.ms)[Math.floor(list.length / 2)];
  const failed = checks.filter(({ ok }) => !ok);
  return {
    verdict: failed.length === 0 ? "PASS" : "FAIL", site: origin, runs,
    cold: median(visits.cold), warm: median(visits.warm), requests: hits.length,
    checks: [...new Set(checks.map(({ name }) => name))].map((name) => ({ name, ok: !failed.some((entry) => entry.name === name) })),
    failed,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [runs = "3", ...tester] = process.argv.slice(2);
  if (!/^[1-9]$/.test(runs)) throw new Error("Usage: npm run cold-load -- [runs 1-9] [cozy-tester.py options]");
  const script = fileURLToPath(new URL("../../../scripts/cozy-tester.py", import.meta.url));
  const answer = execFileSync("python3", [script, "--target", "sprout", "--json", ...tester], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  const report = await runColdLoad((JSON.parse(answer) as { sign_in_url: string }).sign_in_url, Number(runs));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.verdict === "PASS" ? 0 : 1;
}
