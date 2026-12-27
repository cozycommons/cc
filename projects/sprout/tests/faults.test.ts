import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { SproutApp } from "../src/app";
import { askObject, routeOf, safeMessage, startTwice } from "../src/failures";
import { runSproutMigrations } from "../src/migrations";
import type { SproutStorage } from "../src/storage";
import { bundleWorker, sproutWorker } from "./runtime";

const USER = "10000000-0000-4000-8000-00000000000a";
const NEW_USER = "10000000-0000-4000-8000-00000000000c";
const bytes = (text: string) => new TextEncoder().encode(text).length;

describe("boot and search on the real Worker", () => {
  let runtime: Miniflare;
  const send = (path: string, { user = USER, body }: { user?: string; body?: unknown } = {}) =>
    runtime.dispatchFetch(new URL(path, "https://sprout.test"), {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Commons-App-User": user, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const read = async <T>(path: string, user?: string) => (await (await send(path, { user })).json()) as T;

  beforeAll(async () => {
    runtime = new Miniflare({ cf: false, workers: [sproutWorker(await bundleWorker("src/worker.ts"), {})] });
    await runtime.ready;
    for (let batch = 0; batch < 5; batch += 1) {
      const items = Array.from({ length: 100 }, (_, i) => ({
        language: "cantonese",
        text: `我想要一杯凍檸茶少甜走冰然後再加一份多士唔該晒你呀${batch}-${i}`,
        reading: "ngo5 soeng2 jiu3 jat1 bui1 dung3 ning4 caa4",
        english: "Synthetic Order",
      }));
      expect((await send("/api/sprout/corpus/ingest", { body: { items, add_to_review: true } })).status).toBe(200);
    }
    for (let i = 0; i < 12; i += 1) {
      const body = { lane: "cantonese", title: `Class ${i}`, raw_notes: "Synthetic notes. ".repeat(600), ingest_lines: false };
      expect((await send("/api/sprout/tutor", { body })).status).toBe(201);
    }
  }, 30_000);
  afterAll(() => runtime?.dispose());

  test.each([16, 17, 25, 300, 2_000])("a search of %i Han characters answers 200", async (length) => {
    const q = "我想要一杯凍檸茶少甜走冰然後再加一份多士唔該晒你呀".repeat(100).slice(0, length);
    const response = await send(`/api/sprout/corpus?q=${encodeURIComponent(q)}&include_open=1`);
    expect(response.status).toBe(200);
    const { items } = (await response.json()) as { items: unknown[] };
    expect(items.length > 0).toBe(length <= 25);
  });

  test("search ignores case and treats % and _ as plain characters", async () => {
    const found = async (q: string) => (await read<{ total: number }>(`/api/sprout/corpus?q=${encodeURIComponent(q)}`)).total;
    expect(await found("synthetic ORDER")).toBeGreaterThan(0);
    expect(await found("%")).toBe(0);
    expect(await found("_")).toBe(0);
  });

  test("boot data stays under 40 KB for a heavy account while its counts stay complete", async () => {
    type State = { user_id: string; user_prefs: object; ear_cards: { id: string }[]; tutor_sessions: object[]; stats: object };
    const text = await (await send("/api/sprout/state")).text();
    expect(bytes(text)).toBeLessThan(40_000);
    const state = JSON.parse(text) as State;
    expect(state.user_id).toBe(USER);
    expect(state.user_prefs).toMatchObject({ onboarding_completed: false });
    expect(state.stats).toMatchObject({ total_cards: 500, due_cards: 500, mastered_cards: 0, personal_corpus_count: 500 });
    expect(state.ear_cards.length).toBeGreaterThan(8);
    expect(state.tutor_sessions).toHaveLength(12);
    expect(state.tutor_sessions[0]).not.toHaveProperty("raw_notes");
    expect(bytes(await (await send("/api/sprout/state", { user: NEW_USER })).text())).toBeLessThan(2_000);
  });

  test("pages of cards add up to every card exactly once", async () => {
    const ids: string[] = [];
    for (let after: string | null = ""; after !== null; ) {
      const page: { cards: { id: string }[]; next: string | null } = await read(`/api/sprout/cards?after=${after}`);
      ids.push(...page.cards.map(({ id }) => id));
      after = page.next;
    }
    expect(ids).toHaveLength(500);
    expect(new Set(ids).size).toBe(500);
  });

  test("the open bank sends only what the app shows", async () => {
    const text = await (await send("/api/sprout/open-bank")).text();
    expect(bytes(text)).toBeLessThan(16_000);
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(["learn_shelf", "license", "minimal_pairs", "version"]);
  });
});

describe("failures", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const lines = () => log.mock.calls.map(([line]) => JSON.parse(String(line)));
  afterEach(() => void log.mockClear());
  const get = (path = "/api/sprout/state", init?: RequestInit) => new Request(`https://sprout.test${path}`, init);
  const broken = (error: unknown): SproutStorage => ({
    query: () => { throw error; },
    transaction: (callback) => callback(),
  });
  const stubs = (...answers: (Response | Error)[]) => {
    const fetch = vi.fn(async () => {
      const answer = answers.shift();
      if (answer instanceof Response) return answer;
      throw answer;
    });
    return { fetch, stub: () => ({ fetch }) as unknown as Pick<Fetcher, "fetch"> };
  };

  test("an unhandled error is logged with its route and code, and without private text", async () => {
    const error = Object.assign(new Error('near "唔該晒": syntax error for me@example.com token abcdefghijklmnopqrstuvwxyz0123'), {
      code: "SQLITE_ERROR",
    });
    const response = await new SproutApp(broken(error)).fetch(get(`/api/sprout/corpus?q=${encodeURIComponent("私人句子")}`));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ detail: "Internal server error" });
    expect(lines()).toEqual([
      {
        event: "sprout_request_failed", method: "GET", route: "/api/sprout/corpus", error: "Error",
        message: "near [text]: syntax error for [text] token [id]", code: "SQLITE_ERROR", transient: false,
      },
    ]);
  });

  test("routes keep their shape but lose ids, invite tokens and words", () => {
    expect(routeOf(`/api/sprout/cards/${USER}`)).toBe("/api/sprout/cards/:id");
    expect(routeOf("/api/sprout/saved-lines/tea-house/l1")).toBe("/api/sprout/saved-lines/:id/:id");
    expect(routeOf("/table/join/secret")).toBe("/:id/join/:id");
    expect(safeMessage(new Error("UNIQUE constraint failed: ear_cards.source_id: SQLITE_CONSTRAINT_UNIQUE"))).toBe(
      "UNIQUE constraint failed: ear_cards.source_id: SQLITE_CONSTRAINT_UNIQUE",
    );
  });

  test("a storage reset inside the app answers 503 so the browser retries its read", async () => {
    const reset = new Error("Durable Object reset because its code was updated.");
    const response = await new SproutApp(broken(reset)).fetch(get());
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(lines()[0]).toMatchObject({ transient: true });
  });

  test("a read is tried once more on a new stub, and a second failure is a 503", async () => {
    const recovers = stubs(new Error("reset"), Response.json({ ok: true }));
    expect((await askObject(recovers.stub, get())).status).toBe(200);
    expect(recovers.fetch).toHaveBeenCalledTimes(2);

    const down = stubs(new Error("reset"), new Error("reset"), Response.json({}));
    expect((await askObject(down.stub, get())).status).toBe(503);
    expect(down.fetch).toHaveBeenCalledTimes(2);
  });

  test("writes, sockets and overloaded objects are never tried twice", async () => {
    const overloaded = Object.assign(new Error("busy"), { overloaded: true });
    for (const [request, error] of [
      [get("/api/sprout/review", { method: "POST", body: "{}" }), new Error("reset")],
      [get("/api/speech/agent", { headers: { Upgrade: "websocket" } }), new Error("reset")],
      [get(), overloaded],
    ] as const) {
      const { fetch, stub } = stubs(error, Response.json({}));
      expect((await askObject(stub, request)).status).toBe(503);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  test("a start that fails once recovers, and one that keeps failing reports its error", () => {
    let calls = 0;
    const query = () => {
      calls += 1;
      if (calls === 1) throw new Error("storage reset");
      return [];
    };
    startTwice(() => runSproutMigrations({ query, transaction: (callback) => callback() }));
    expect(lines()).toEqual([expect.objectContaining({ event: "sprout_startup_failed", message: "storage reset" })]);
    expect(() => startTwice(() => { throw new Error("still down"); })).toThrow("still down");
  });
});
