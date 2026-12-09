import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, test } from "vitest";

let runtime: Miniflare;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ["src/worker.ts"],
    bundle: true,
    format: "esm",
    write: false,
    external: ["cloudflare:workers"],
  });
  runtime = new Miniflare({
    cf: false,
    workers: [{
      config: {
        name: "ping",
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: {
          mainModule: "worker.js",
          modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0].text } },
        },
        env: { PING: { type: "durable-object", worker: "ping", exportName: "PingAppDO" } },
        exports: { PingAppDO: { type: "durable-object", storage: "sqlite" } },
      },
    }],
  });
  await runtime.ready;
}, 15_000);

afterAll(async () => { await runtime?.dispose(); });

function request(path: string, method = "GET") {
  return runtime.dispatchFetch(new URL(path, "https://ping.test"), { method });
}

test("reports the Worker health", async () => {
  const response = await request("/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, app: "ping" });
});

test("persists increments and the latest ISO timestamp across requests", async () => {
  const initial = await request("/api/ping");
  expect(initial.status).toBe(200);
  expect(await initial.json()).toEqual({ count: 0, last_ping_at: null });

  for (const count of [1, 2]) {
    const response = await request("/api/ping", "POST");
    expect(response.status).toBe(200);
    const state = await response.json();
    expect(state).toEqual({ count, last_ping_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) });
    expect(await (await request("/api/ping")).json()).toEqual(state);
  }
});

test("rejects unsupported methods", async () => {
  const response = await request("/api/ping", "PUT");
  expect(response.status).toBe(405);
  expect(response.headers.get("Allow")).toBe("GET, POST");
});
