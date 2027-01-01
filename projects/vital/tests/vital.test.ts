import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { Miniflare, type ReplaceWorkersTypes } from "miniflare";
import { parseConfigFileTextToJson } from "typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
  FEED_URL, FeedUnavailableError, fetchLiveCount, formatNewYorkTimestamp, getNewYorkSlot,
  parseFeedResponse, typicalForDate,
} from "../src/feed";
import week from "../src/week.json";
import type { VitalAppDO } from "./fixture";

test("isolates the verification Worker and disables public Worker URLs in both configs", () => {
  const [production, verification] = ["wrangler.jsonc", "wrangler.verify.jsonc"].map(filename => {
    const contents = readFileSync(new URL(`../${filename}`, import.meta.url), "utf8");
    const parsed = parseConfigFileTextToJson(filename, contents);
    expect(parsed.error).toBeUndefined();
    const config: unknown = parsed.config;
    assert.ok(config && typeof config === "object" && "name" in config);
    expect(config).toMatchObject({
      name: expect.any(String),
      workers_dev: false,
      preview_urls: false,
    });
    return config.name;
  });
  expect(production).not.toBe(verification);
});

describe("VITAL Worker with SQLite", () => {
  let runtime: Miniflare;
  beforeAll(async () => {
    const bundle = await build({
      entryPoints: ["tests/fixture.ts"], bundle: true, format: "esm", write: false,
      external: ["cloudflare:workers"],
    });
    runtime = new Miniflare({
      cf: false,
      workers: [{
        config: {
          name: "vital",
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0].text } },
          },
          env: { VITAL: { type: "durable-object", worker: "vital", exportName: "VitalAppDO" } },
          exports: { VitalAppDO: { type: "durable-object", storage: "sqlite" } },
        },
      }],
    });
    await runtime.ready;
  }, 15_000);
  afterAll(async () => { await runtime?.dispose(); });

  async function object() {
    const { VITAL: namespace } = await runtime.getBindings<{ VITAL: ReplaceWorkersTypes<DurableObjectNamespace<VitalAppDO>> }>();
    return namespace.get(namespace.idFromName("singleton"));
  }

  beforeEach(async () => { await (await object()).configure(191); });
  function request(path: string, method = "GET") {
    return runtime.dispatchFetch(new URL(path, "https://vital.test"), { method });
  }

  test("serves health and the complete weekly baseline on GET and HEAD", async () => {
    for (const [path, body, cache] of [
      ["/health", { ok: true, app: "vital" }, "no-store"],
      ["/api/vital/week", week, "public, max-age=300"],
    ] satisfies [string, unknown, string][]) {
      const response = await request(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe(cache);
      expect(await response.json()).toEqual(body);

      const head = await request(path, "HEAD");
      expect(head.status).toBe(200);
      expect(head.headers.get("Cache-Control")).toBe(cache);
      expect(await head.text()).toBe("");
    }
    expect(week.hours.map(day => day.length)).toEqual(Array(7).fill(24));
  });

  test("coalesces simultaneous refreshes and writes one sample per refresh", async () => {
    const path = "/api/vital/now";
    const results = await Promise.all(Array.from({ length: 5 }, () => request(path)));
    for (const response of results) {
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    const bodies = await Promise.all(results.map(response => response.json()));
    const db = await object();
    const first = await db.inspect();
    const at = first.cache[0].fetched_at;
    expect(first.calls).toBe(1);
    expect(bodies).toEqual(Array(5).fill({
      people: 191, at: formatNewYorkTimestamp(new Date(at)), typical: typicalForDate(week, new Date(at)),
    }));
    expect(first.samples).toEqual([{ gym_id: "brooklyn", recorded_at: at, people: 191 }]);

    expect(await (await request(path)).json()).toEqual(bodies[0]);
    const head = await request(path, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("Cache-Control")).toBe("no-store");
    expect(await head.text()).toBe("");
    expect(await db.inspect()).toEqual(first);

    await db.expire("success");
    expect((await request(path)).status).toBe(200);
    const second = await db.inspect();
    expect(second.calls).toBe(2);
    expect(second.samples).toHaveLength(2);
  });

  test("persists a 30-second cooldown with no samples when upstream fails", async () => {
    const db = await object();
    await db.configure(null);
    const started = Date.now();
    const errors = await Promise.all(Array.from({ length: 4 }, () => request("/api/vital/now")));
    for (const response of [...errors, await request("/api/vital/now")]) {
      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ detail: "The VITAL headcount is unavailable right now." });
    }
    const initial = await db.inspect();
    expect(initial.calls).toBe(1);
    expect(initial.samples).toHaveLength(0);
    const retry = Date.parse(initial.cache[0].retry_after);
    expect(retry).toBeGreaterThanOrEqual(started + 30_000);
    expect(retry).toBeLessThanOrEqual(Date.now() + 30_000);
    await db.expire("failure");
    expect((await request("/api/vital/now")).status).toBe(503);
    expect((await db.inspect()).calls).toBe(2);
  });

  test("stores and serves a zero count", async () => {
    const db = await object();
    await db.configure(0);
    for (let i = 0; i < 2; i += 1) {
      expect(await (await request("/api/vital/now")).json()).toMatchObject({ people: 0 });
    }
    const state = await db.inspect();
    expect(state.calls).toBe(1);
    expect(state.samples).toMatchObject([{ people: 0 }]);
  });

  test("prunes only the oldest 500 expired Brooklyn samples per successful refresh", async () => {
    const db = await object();
    await db.addOldSamples();
    expect((await request("/api/vital/now")).status).toBe(200);
    const { samples } = await db.inspect();
    expect(samples).toHaveLength(12);
    expect(samples[0]).toMatchObject({ gym_id: "other", people: 0 });
    expect(samples[1]).toMatchObject({ gym_id: "brooklyn", people: 500 });
    expect(samples.at(-1)).toMatchObject({ people: 191 });
  });

  test("rejects mutations and returns JSON for unmatched API routes including the SQL probe", async () => {
    for (const path of ["/health", "/api/vital/now", "/api/vital/week"]) {
      for (const method of ["POST", "DELETE"]) {
        const response = await request(path, method);
        expect(response.status).toBe(405);
        expect(response.headers.get("Allow")).toBe("GET, HEAD");
        expect(await response.json()).toEqual({ detail: "Method not allowed." });
      }
    }
    for (const [method, path] of [["POST", "/api/vital/sql"], ["GET", "/api/unknown"]]) {
      const response = await request(path, method);
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ detail: "Not found." });
    }
  });
});

describe("Safespace feed", () => {
  afterAll(() => vi.useRealTimers());

  test("fetches only the fixed URL, rejects redirects, and preserves zero", async () => {
    const upstream = vi.fn(async () => new Response(" 0\n"));
    expect(await fetchLiveCount(upstream)).toBe(0);
    expect(upstream).toHaveBeenCalledExactlyOnceWith(FEED_URL, {
      redirect: "manual", signal: expect.any(AbortSignal),
    });
    const redirected = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { Location: "https://example.com/" },
    }));
    await expect(fetchLiveCount(redirected)).rejects.toBeInstanceOf(FeedUnavailableError);
  });

  test("uses fetch options supported by workerd without throwing a redirect TypeError", async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { fetchLiveCount } from "./src/feed.ts";
          export default {
            async fetch(_req, env) {
              const count = await fetchLiveCount((url, init) => env.UPSTREAM.fetch(new Request(url, init)));
              return Response.json({ count });
            },
          };
        `,
        resolveDir: process.cwd(),
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      write: false,
    });
    const runtime = new Miniflare({
      cf: false,
      workers: [
        {
          config: {
            name: "probe",
            compatibilityDate: "2026-12-01",
            compatibilityFlags: ["nodejs_compat"],
            manifest: {
              mainModule: "worker.js",
              modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0].text } },
            },
            env: { UPSTREAM: { type: "worker", worker: "upstream" } },
          },
        },
        {
          config: {
            name: "upstream",
            compatibilityDate: "2026-12-01",
            manifest: {
              mainModule: "upstream.js",
              modules: {
                "upstream.js": {
                  type: "esm",
                  contents: `export default { fetch() { return new Response("142\\n"); } };`,
                },
              },
            },
          },
        },
      ],
    });
    try {
      await runtime.ready;
      const response = await runtime.dispatchFetch("https://probe.test/");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ count: 142 });
    } finally {
      await runtime.dispose();
    }
  });

  test("rejects a streamed body over 64 bytes even without Content-Length", async () => {
    const cancelled = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(" ".repeat(64)));
        controller.enqueue(new Uint8Array([0x30]));
      },
      cancel: cancelled,
    });
    await expect(parseFeedResponse(new Response(body))).rejects.toBeInstanceOf(FeedUnavailableError);
    expect(cancelled).toHaveBeenCalledOnce();
    await expect(parseFeedResponse(new Response(" ".repeat(63) + "0"))).resolves.toBe(0);
  });

  test.each(["19 people", "-1", "1.5", "", "9007199254740992"])("rejects invalid counts %j", async (text) => {
    await expect(parseFeedResponse(new Response(text))).rejects.toBeInstanceOf(FeedUnavailableError);
  });

  test("rejects an error status and invalid UTF-8", async () => {
    await expect(parseFeedResponse(new Response("191", { status: 503 }))).rejects.toBeInstanceOf(FeedUnavailableError);
    await expect(parseFeedResponse(new Response(new Uint8Array([0xff])))).rejects.toBeInstanceOf(FeedUnavailableError);
  });

  test.each(["headers", "body"])("times out stalled %s at four seconds", async (stage) => {
    vi.useFakeTimers();
    try {
      const upstream = vi.fn<typeof fetch>(async (_url, init) => {
        const signal = init?.signal;
        if (stage === "headers") {
          return new Promise<Response>((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([0x31]));
            signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
          },
        }));
      });
      const result = expect(fetchLiveCount(upstream)).rejects.toBeInstanceOf(FeedUnavailableError);
      await vi.advanceTimersByTimeAsync(3999);
      expect(upstream.mock.calls[0][1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(upstream.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("formats both occurrences of a repeated New York hour at the DST boundary", () => {
    const daylight = new Date("2026-11-01T05:30:00Z");
    const standard = new Date("2026-11-01T06:30:00Z");
    expect(formatNewYorkTimestamp(daylight)).toBe("2026-11-01T01:30:00-04:00");
    expect(formatNewYorkTimestamp(standard)).toBe("2026-11-01T01:30:00-05:00");
    expect(getNewYorkSlot(daylight)).toEqual({ dayIndex: 6, hour: 1 });
    expect(getNewYorkSlot(standard)).toEqual({ dayIndex: 6, hour: 1 });
    expect(typicalForDate(week, standard)).toBe(week.hours[6][1]);
    expect(typicalForDate({ hours: [] }, standard)).toBeNull();
  });
});
