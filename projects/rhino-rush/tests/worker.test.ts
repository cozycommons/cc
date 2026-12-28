import { ReadableStream } from "node:stream/web";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, test } from "vitest";

const scores = "/api/rhino-rush/scores";
const run = { level: 3, score: 1200, duration_ms: 61_000 };
let runtime: Miniflare;

// The real Worker, plus a way to query the database and to reach an object by another name.
const harness = `
  import app, { RhinoRushDO as Base } from "./src/worker.ts";
  export class RhinoRushDO extends Base {
    ask(sql) { return this.db.query(sql).toArray(); }
  }
  export default {
    async fetch(request, env, ctx) {
      const { pathname } = new URL(request.url);
      if (!pathname.startsWith("/test/")) return app.fetch(request, env, ctx);
      const { name, method, args } = await request.json();
      const object = env.RHINO_RUSH.get(env.RHINO_RUSH.idFromName(name));
      try {
        return Response.json({ value: await object[method](...args) });
      } catch (error) {
        return Response.json({ error: error.message });
      }
    },
  };
`;

beforeAll(async () => {
  const bundle = await build({
    stdin: { contents: harness, resolveDir: "." },
    bundle: true,
    format: "esm",
    write: false,
    external: ["cloudflare:workers"],
  });
  runtime = new Miniflare({
    cf: false,
    workers: [{
      config: {
        name: "rhino-rush",
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: {
          mainModule: "worker.js",
          modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0].text } },
        },
        env: { RHINO_RUSH: { type: "durable-object", worker: "rhino-rush", exportName: "RhinoRushDO" } },
        exports: { RhinoRushDO: { type: "durable-object", storage: "sqlite" } },
      },
    }],
  });
  await runtime.ready;
}, 15_000);

afterAll(async () => { await runtime?.dispose(); });

const player = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const identity = (user: string, role = "member") => ({ "X-Commons-App-User": user, "X-Commons-App-Role": role });

function request(path: string, method = "GET", headers: Record<string, string> = {}, body?: string) {
  return runtime.dispatchFetch(new URL(path, "https://rhino.test"), { method, headers, body });
}

const save = (user: string, body: unknown = run, headers: Record<string, string> = {}) =>
  request(scores, "POST", { ...identity(user), ...headers }, typeof body === "string" ? body : JSON.stringify(body));

async function call(name: string, method: string, ...args: unknown[]) {
  const response = await request("/test/call", "POST", {}, JSON.stringify({ name, method, args }));
  const answer: any = await response.json();
  return answer;
}

async function board() {
  const response = await request(scores);
  expect(response.status).toBe(200);
  const body: any = await response.json();
  return body;
}

test("reports the Worker health", async () => {
  const response = await request("/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, app: "rhino-rush" });
});

test.each([
  ["a member", identity(player(1)), { user_id: player(1), role: "member" }],
  ["an uppercase ID", identity("ABCDEF00-0000-4000-8000-000000000001", "owner"),
    { user_id: "abcdef00-0000-4000-8000-000000000001", role: "owner" }],
  ["a guest", { "X-Commons-App-Role": "public" }, { user_id: null, role: "public" }],
  ["an unknown role", identity(player(1), "admin"), { user_id: null, role: "public" }],
  ["a malformed ID", identity("someone", "member"), { user_id: null, role: "public" }],
])("identifies %s", async (_, headers, expected) => {
  const response = await request("/api/rhino-rush/health", "GET", headers);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual(expected);
});

test("refuses unknown API paths and methods", async () => {
  expect((await request("/api/rhino-rush/other")).status).toBe(404);
  const response = await request(scores, "DELETE", identity(player(1)));
  expect(response.status).toBe(405);
  expect(response.headers.get("Allow")).toBe("GET, POST");
});

test("refuses runs it should not save, and saves none of them", async () => {
  const before = await board();
  const refused: Record<string, string>[] = [{}, { "X-Commons-App-Role": "public" }, identity(player(2), "public"), identity("someone")];
  for (const headers of refused) {
    expect((await request(scores, "POST", headers, JSON.stringify(run))).status).toBe(401);
  }
  expect((await save(player(2), run, { "X-Rhino-Account": player(3) })).status).toBe(409);
  for (const body of [
    "", "{", "[]", "null", { ...run, level: 0 }, { ...run, level: 15 }, { ...run, level: 1.5 }, { ...run, score: -1 },
    { ...run, score: "9" }, { ...run, duration_ms: 0 }, { ...run, duration_ms: 86_400_001 }, { level: 3, score: 1 },
    { ...run, name: "Ann" },
  ]) {
    expect((await save(player(2), body)).status, JSON.stringify(body)).toBe(422);
  }
  expect((await save(player(2), " ".repeat(1025))).status).toBe(413);
  expect(await board()).toEqual(before);
});

test("caps a streamed body that declares no length", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let n = 0; n < 3; n++) controller.enqueue(new Uint8Array(512).fill(32));
      controller.close();
    },
  });
  const response = await runtime.dispatchFetch("https://rhino.test" + scores, {
    method: "POST", headers: identity(player(2)), body, duplex: "half",
  });
  expect(response.status).toBe(413);
});

test("lists the best and latest runs without naming a player", async () => {
  for (const [user, saved] of [
    [player(4), { level: 14, score: 0, duration_ms: 90_000 }],
    [player(5), { level: 14, score: 0, duration_ms: 80_000 }],
    [player(4), { level: 2, score: 5000, duration_ms: 30_000 }],
  ] as const) {
    expect((await save(user, saved, { "X-Rhino-Account": user.toUpperCase() })).status).toBe(201);
  }
  const body = await board();
  expect(body.stats).toEqual({ runs: 3, best_score: 5000, furthest_level: 14 });
  expect(body.top.map((r: any) => [r.level, r.duration_ms])).toEqual([[14, 80_000], [14, 90_000], [2, 30_000]]);
  expect(body.recent.map((r: any) => r.duration_ms)).toEqual([30_000, 80_000, 90_000]);
  for (const saved of [...body.top, ...body.recent]) {
    expect(Object.keys(saved).sort()).toEqual(["duration_ms", "level", "recorded_at", "score"]);
  }
  expect(JSON.stringify(body)).not.toContain("10000000-0000");
});

test("limits each player to 30 runs in the window, even at once", async () => {
  const answers = await Promise.all(Array.from({ length: 35 }, () => save(player(6))));
  expect(answers.filter(({ status }) => status === 201)).toHaveLength(30);
  const refused = answers.filter(({ status }) => status === 429);
  expect(refused).toHaveLength(5);
  const wait = Number(refused[0].headers.get("Retry-After"));
  expect(wait).toBeGreaterThan(590);
  expect(wait).toBeLessThanOrEqual(600);
  expect((await save(player(7))).status).toBe(201);
});

test("keeps the latest 500 runs, while the totals count every run", async () => {
  const before = (await board()).stats.runs;
  for (let n = 0; n < 17; n++) {
    const answers = await Promise.all(Array.from({ length: 30 }, () => save(player(100 + n), { ...run, level: 1, score: 1 })));
    expect(answers.every(({ status }) => status === 201)).toBe(true);
  }
  const body = await board();
  expect(body.stats).toEqual({ runs: before + 510, best_score: 5000, furthest_level: 14 });
  expect(body.top.every(({ level }: any) => level === 1)).toBe(true);
  expect((await call("singleton", "ask", "SELECT count(*) AS kept, min(id) AS oldest, max(id) AS latest FROM runs")).value)
    .toEqual([{ kept: 500, oldest: before + 11, latest: before + 510 }]);
});

test("refuses to work as any object but the singleton", async () => {
  expect(await call("other", "scores")).toEqual({ error: "Not the Rhino Rush singleton." });
  expect(await call("other", "record", player(8), run)).toEqual({ error: "Not the Rhino Rush singleton." });
  expect((await call("other", "ask", "SELECT count(*) AS runs FROM runs")).value).toEqual([{ runs: 0 }]);
});

test("finds expired rate-limit rows by index", async () => {
  const { value } = await call("singleton", "ask", "EXPLAIN QUERY PLAN DELETE FROM recorders WHERE recorded_at <= 1");
  expect(value.map(({ detail }: any) => detail).join()).toContain("idx_recorders_expiry");
});
