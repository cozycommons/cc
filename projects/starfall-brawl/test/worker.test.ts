import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterEach, beforeEach, beforeAll, expect, test } from "vitest";
import { matchReport } from "../src/account.js";
import { ROSTER } from "../src/fighters.js";
import { createMatch, stepMatch } from "../src/sim.js";

const user = "10000000-0000-4000-8000-000000000001";
const match = { fighters: ["astra", "nix"], winner: 1, cpu: 0, stage: "skyhold", seconds: 75 };
const player = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// The real Worker, plus Durable Object methods that only these tests can call.
const entry = `
  import { StarfallDO as Base } from "./src/worker.ts";
  export { default } from "./src/worker.ts";
  export class StarfallDO extends Base {
    recordMany(entries) { return entries.map(([user, match, now]) => this.record(user, match, now).kind); }
    stored() { return this.db.query("SELECT COUNT(*) AS count, MIN(seconds) AS oldest FROM matches").one(); }
  }
`;

let script: string;
let runtime: Miniflare;

beforeAll(async () => {
  const bundle = await build({
    stdin: { contents: entry, resolveDir: ".", loader: "ts" }, bundle: true, format: "esm", write: false, external: ["cloudflare:workers"],
  });
  script = bundle.outputFiles[0].text;
}, 15_000);

beforeEach(async () => {
  runtime = new Miniflare({
    cf: false,
    workers: [{
      config: {
        name: "starfall-brawl",
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: script } } },
        env: { STARFALL: { type: "durable-object", worker: "starfall-brawl", exportName: "StarfallDO" } },
        exports: { StarfallDO: { type: "durable-object", storage: "sqlite" } },
      },
    }],
  });
  await runtime.ready;
}, 15_000);

afterEach(async () => { await runtime?.dispose(); });

function get(path: string, headers?: Record<string, string>) {
  return runtime.dispatchFetch("https://starfall.test" + path, { headers });
}

const identity = (id: string, role = "member") => ({ "X-Commons-App-User": id, "X-Commons-App-Role": role });

function post(body: unknown, headers: Record<string, string> = identity(user)) {
  return runtime.dispatchFetch("https://starfall.test/api/starfall/matches", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function stats(): Promise<any> {
  return (await get("/api/starfall/stats")).json();
}

test("health routes report the Worker and the signed-in player without caching", async () => {
  const health = await get("/health");
  expect(await health.json()).toEqual({ ok: true, app: "starfall-brawl" });

  const anonymous = await get("/api/starfall/health", { "X-Commons-App-Role": "public" });
  expect(anonymous.headers.get("Cache-Control")).toBe("no-store");
  expect(await anonymous.json()).toEqual({ status: "ok", user_id: null, role: "public" });

  const member = await get("/api/starfall/health", { "X-Commons-App-User": user, "X-Commons-App-Role": "member" });
  expect(member.headers.get("Cache-Control")).toBe("no-store");
  expect(await member.json()).toEqual({ status: "ok", user_id: user, role: "member" });
});

test("anyone can read empty stats for every fighter", async () => {
  expect(await stats()).toEqual({
    matches: 0, fighters: ROSTER.map(({ id }) => ({ id, played: 0, wins: 0 })), recent: [],
  });
});

test("a signed-in player's results add up, including draws and mirror matches, and expose no user ID", async () => {
  for (const body of [match, { ...match, winner: null }, { ...match, fighters: ["nix", "nix"], winner: 0, cpu: 9 }]) {
    const response = await post(body);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ recorded: true });
  }
  const result = await stats();
  expect(result.matches).toBe(3);
  expect(result.fighters).toEqual([
    { id: "astra", played: 2, wins: 0 }, { id: "torq", played: 0, wins: 0 },
    { id: "solene", played: 0, wins: 0 }, { id: "nix", played: 4, wins: 2 },
  ]);
  expect(result.recent).toHaveLength(3);
  expect(result.recent[0]).toEqual({
    ...match, fighters: ["nix", "nix"], winner: 0, cpu: 9,
    played_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
  });
  expect(JSON.stringify(result)).not.toContain(user);
});

test("the report built from a finished simulation is accepted", async () => {
  const m = createMatch({ chars: [2, 3], stage: 1, stocks: 1, cpu: [9, 6], seed: 7 });
  while (!m.over) stepMatch(m);
  expect((await post(matchReport(m))).status).toBe(201);
  expect((await stats()).recent[0]).toMatchObject({ fighters: ["solene", "nix"], stage: "zenith", cpu: 6 });
});

test("health and recording agree that a player needs both a user ID and a signed-in role", async () => {
  const refused: Record<string, string>[] = [
    {}, { "X-Commons-App-Role": "public" }, { "X-Commons-App-Role": "member" }, { "X-Commons-App-User": user },
    identity(user, "public"), identity(user, "admin"), identity(user, "Owner"), identity(user, ""),
    identity("", "member"), identity("not-a-uuid"), identity(`${user}x`),
  ];
  for (const headers of refused) {
    expect((await post(match, headers)).status, JSON.stringify(headers)).toBe(401);
    expect(await (await get("/api/starfall/health", headers)).json(), JSON.stringify(headers))
      .toEqual({ status: "ok", user_id: null, role: "public" });
  }
  expect((await stats()).matches).toBe(0);

  for (const role of ["member", "contributor", "owner"]) {
    expect((await post(match, identity(user, role))).status).toBe(201);
    expect(await (await get("/api/starfall/health", identity(user, role))).json())
      .toEqual({ status: "ok", user_id: user, role });
  }
  expect((await stats()).matches).toBe(3);
});

test("refuses a match from a page that was opened for another account", async () => {
  const switched = await post(match, { ...identity(player(2)), "X-Starfall-Account": user });
  expect(switched.status).toBe(409);
  expect(switched.headers.get("Cache-Control")).toBe("no-store");
  expect((await stats()).matches).toBe(0);
  expect((await post(match, { ...identity(user), "X-Starfall-Account": user })).status).toBe(201);
  expect((await stats()).matches).toBe(1);
});

test("only the singleton Durable Object records or reads stats", async () => {
  const namespace: any = await runtime.getDurableObjectNamespace("STARFALL");
  const other = namespace.getByName("other");
  await expect(other.record(user, match)).rejects.toThrow("Not the Starfall Brawl stats object.");
  await expect(other.stats()).rejects.toThrow("Not the Starfall Brawl stats object.");
  expect(await other.stored()).toEqual({ count: 0, oldest: null });
  expect(await namespace.getByName("singleton").record(user, match)).toEqual({ kind: "recorded" });
});

test("rejects malformed, unknown and oversized matches without storing them", async () => {
  const invalid: unknown[] = [
    "", "{", [], null, {},
    { ...match, fighters: ["astra"] },
    { ...match, fighters: ["astra", "nix", "torq"] },
    { ...match, fighters: ["astra", "mario"] },
    { ...match, fighters: ["astra", "toString"] },
    { ...match, winner: 2 },
    { ...match, winner: "nix" },
    { ...match, cpu: 10 },
    { ...match, stage: "moon" },
    { ...match, seconds: -1 },
    { ...match, seconds: 1.5 },
    { ...match, seconds: 3601 },
    { ...match, user_id: user },
  ];
  for (const body of invalid) {
    expect((await post(body)).status, JSON.stringify(body)).toBe(400);
  }
  expect((await post(JSON.stringify(match) + " ".repeat(1024))).status).toBe(413);
  expect((await stats()).matches).toBe(0);
});

test("limits each player separately and lets them record again in the next window", async () => {
  for (let i = 0; i < 30; i++) expect((await post(match)).status).toBe(201);
  const limited = await post(match);
  expect(limited.status).toBe(429);
  const retryAfter = Number(limited.headers.get("Retry-After"));
  expect(retryAfter).toBeGreaterThan(0);
  expect(retryAfter).toBeLessThanOrEqual(600);
  expect((await stats()).matches).toBe(30);
  expect((await post(match, identity(player(2)))).status).toBe(201);

  const namespace: any = await runtime.getDurableObjectNamespace("STARFALL");
  const object = namespace.getByName("singleton");
  expect(await object.record(user, match, Date.now() + 9 * 60_000)).toMatchObject({ kind: "limited" });
  expect(await object.record(user, match, Date.now() + 10 * 60_000)).toEqual({ kind: "recorded" });
});

test("keeps the latest 500 matches while totals keep counting", async () => {
  const namespace: any = await runtime.getDurableObjectNamespace("STARFALL");
  const object = namespace.getByName("singleton");
  const kinds = await object.recordMany(Array.from({ length: 505 }, (_, i) =>
    [player(Math.floor(i / 30)), { ...match, seconds: i }, Date.now()]));
  expect(new Set(kinds)).toEqual(new Set(["recorded"]));
  const result = await stats();
  expect(result.matches).toBe(505);
  expect(result.recent).toHaveLength(20);
  expect(result.recent[0].seconds).toBe(504);
  expect(await object.stored()).toEqual({ count: 500, oldest: 5 });
});

test("rejects unsupported methods and unknown API paths", async () => {
  const response = await get("/api/starfall/matches");
  expect(response.status).toBe(405);
  expect(response.headers.get("Allow")).toBe("POST");
  expect((await get("/api/starfall/nope")).status).toBe(404);
});
