import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  clearFridgeDataCache,
  fetchFridgeJson,
  getFridgeTicket,
  isSafeFridgeBaseUrl,
  isSafeFridgeMemberPath,
  libraryTitle,
  loadFridgeCatalog,
  loadFridgeCorpusLane,
  loadFridgePacks,
  parseFridgeCatalog,
  peekFridgeTicket,
  safeFridgeMemberUrl,
  searchFridgeCorpus,
} from "./fridgeData";
import type { FridgeLibraryItem } from "./api";

const LIB_ID = "11111111-1111-4111-8111-111111111111";

function makeLib(label: string): FridgeLibraryItem {
  return {
    library_id: LIB_ID,
    label,
    kind: "media",
    entry: "",
    app: "sprout",
    member_count: 10,
    bytes: 1000,
    published_at: "2026-12-18T00:00:00Z",
  };
}

describe("fridgeData hardening", () => {
  beforeEach(() => {
    clearFridgeDataCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("validates base URLs and member paths strictly", () => {
    expect(isSafeFridgeBaseUrl("https://files.cozycommons.dev/fridge/c/tok/")).toBe(true);
    expect(isSafeFridgeBaseUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeFridgeBaseUrl("https://user:pass@files.cozycommons.dev/")).toBe(false);
    expect(isSafeFridgeBaseUrl("not-a-url")).toBe(false);

    expect(isSafeFridgeMemberPath("pdfs/week 1.pdf")).toBe(true);
    expect(isSafeFridgeMemberPath("../secret.json")).toBe(false);
    expect(isSafeFridgeMemberPath("/etc/passwd")).toBe(false);
    expect(isSafeFridgeMemberPath("videos\\a.mp4")).toBe(false);
    expect(isSafeFridgeMemberPath("videos/./a.mp4")).toBe(false);
    expect(isSafeFridgeMemberPath("videos//a.mp4")).toBe(false);
    expect(isSafeFridgeMemberPath("videos/bad\u0000name.mp4")).toBe(false);
    expect(isSafeFridgeMemberPath("a".repeat(1025))).toBe(false);

    expect(safeFridgeMemberUrl("https://files.cozycommons.dev/fridge/c/tok", "pdfs/week 1.pdf")).toBe(
      "https://files.cozycommons.dev/fridge/c/tok/pdfs/week%201.pdf",
    );
    expect(safeFridgeMemberUrl("javascript:alert(1)", "catalog.json")).toBeUndefined();
  });

  test("retries 503 cold thaw, re-warms if first warm fails transiently, and recovers without hanging", async () => {
    let warmCalls = 0;
    let fetchCalls = 0;
    let thawingCallbacks = 0;
    const baseUrl = "https://files.cozycommons.dev/fridge/c/tok1/";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/library/${LIB_ID}/ticket`)) {
          return Response.json({ base_url: baseUrl, expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url.endsWith(`/library/${LIB_ID}/warm`)) {
          warmCalls += 1;
          if (warmCalls === 1) {
            return Response.json({ error: { code: "transient" } }, { status: 503 });
          }
          return Response.json({ items: [{ path: "catalog.json", state: "queued" }] });
        }
        if (url === `${baseUrl}catalog.json`) {
          fetchCalls += 1;
          if (fetchCalls <= 2) {
            return new Response("thawing", { status: 503 });
          }
          return Response.json({ ok: true });
        }
        return new Response("Not Found", { status: 404 });
      }),
    );

    const res = await fetchFridgeJson<{ ok: boolean }>(LIB_ID, "catalog.json", {
      maxAttempts: 5,
      pollMs: 0,
      onThawing: () => {
        thawingCallbacks += 1;
      },
    });
    expect(res).toEqual({ data: { ok: true }, baseUrl });
    expect(warmCalls).toBe(2);
    expect(fetchCalls).toBe(3);
    expect(thawingCallbacks).toBe(2);
  });

  test.each([
    ["http://api.cozycommons.dev/fridge/c/tok/", "https://api.cozycommons.dev/fridge/c/tok/"],
    ["http://localhost:8000/fridge/c/tok/", "http://localhost:8000/fridge/c/tok/"],
  ])("loads files for ticket %s from %s", async (issuedBase, expectedBase) => {
    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/library/${LIB_ID}/ticket`)) {
          return Response.json({ base_url: issuedBase, expires_at: "2099-01-01T00:00:00Z" });
        }
        requested.push(url);
        return Response.json({ ok: true });
      }),
    );

    const res = await fetchFridgeJson(LIB_ID, "catalog.json", { maxAttempts: 1, pollMs: 0 });
    expect(res.baseUrl).toBe(expectedBase);
    expect(requested).toEqual([`${expectedBase}catalog.json`]);
  });

  test("terminates cleanly after maxAttempts on persistent 503 without looping forever", async () => {
    let fetchCalls = 0;
    let warmCalls = 0;
    const baseUrl = "https://files.cozycommons.dev/fridge/c/tok_cold/";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/library/${LIB_ID}/ticket`)) {
          return Response.json({ base_url: baseUrl, expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url.endsWith(`/library/${LIB_ID}/warm`)) {
          warmCalls += 1;
          return Response.json({ items: [{ path: "catalog.json", state: "queued" }] });
        }
        if (url === `${baseUrl}catalog.json`) {
          fetchCalls += 1;
          return new Response("still cold", { status: 503 });
        }
        return new Response("Not Found", { status: 404 });
      }),
    );

    await expect(
      fetchFridgeJson(LIB_ID, "catalog.json", { maxAttempts: 3, pollMs: 0 }),
    ).rejects.toThrow("Fridge returned 503 while thawing catalog.json");
    expect(fetchCalls).toBe(3);
    expect(warmCalls).toBe(1);
  });

  test("refreshes expired tickets on 410 and on approaching expires_at, and bounds repeated 410 loops", async () => {
    let ticketCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/library/${LIB_ID}/ticket`)) {
          ticketCount += 1;
          return Response.json({
            base_url: `https://files.cozycommons.dev/fridge/c/tok_${ticketCount}/`,
            expires_at: "2099-01-01T00:00:00Z",
          });
        }
        if (url === "https://files.cozycommons.dev/fridge/c/tok_1/catalog.json") {
          return new Response("Gone", { status: 410 });
        }
        if (url === "https://files.cozycommons.dev/fridge/c/tok_2/catalog.json") {
          return Response.json({ version: 2, courses: [] });
        }
        return new Response("Not Found", { status: 404 });
      }),
    );

    const recovered = await loadFridgeCatalog(LIB_ID, { maxAttempts: 4, pollMs: 0 });
    expect(ticketCount).toBe(2);
    expect(recovered.baseUrl).toBe("https://files.cozycommons.dev/fridge/c/tok_2/");
    expect(recovered.catalog).toEqual({ version: 2, courses: [] });

    // Persistent 410s terminate once refresh budget is exhausted instead of looping forever.
    clearFridgeDataCache();
    let endlessTickets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/library/${LIB_ID}/ticket`)) {
          endlessTickets += 1;
          return Response.json({
            base_url: `https://files.cozycommons.dev/fridge/c/expired_${endlessTickets}/`,
            expires_at: "2099-01-01T00:00:00Z",
          });
        }
        return new Response("Gone", { status: 410 });
      }),
    );

    await expect(
      fetchFridgeJson(LIB_ID, "catalog.json", { maxAttempts: 10, pollMs: 0 }),
    ).rejects.toThrow("Could not load catalog.json from Fridge (410)");
    expect(endlessTickets).toBe(4);
  });

  test("aborts immediately during thaw poll sleep when AbortSignal fires", async () => {
    const baseUrl = "https://files.cozycommons.dev/fridge/c/tok_abort/";
    const controller = new AbortController();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/library/${LIB_ID}/ticket`)) {
          return Response.json({ base_url: baseUrl, expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url.endsWith(`/library/${LIB_ID}/warm`)) {
          return Response.json({ items: [{ path: "catalog.json", state: "queued" }] });
        }
        return new Response("thawing", { status: 503 });
      }),
    );

    const promise = fetchFridgeJson(LIB_ID, "catalog.json", {
      maxAttempts: 5,
      pollMs: 60_000,
      signal: controller.signal,
      onThawing: () => {
        setTimeout(() => controller.abort(), 10);
      },
    });

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  });

  test("handles malformed JSON and corrupt catalog payloads without poisoning cache", async () => {
    const baseUrl = "https://files.cozycommons.dev/fridge/c/tok_corrupt/";
    let phase = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/library/${LIB_ID}/ticket`)) {
          return Response.json({ base_url: baseUrl, expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url === `${baseUrl}catalog.json`) {
          phase += 1;
          if (phase === 1) {
            return new Response("{not-valid-json", { status: 200, headers: { "Content-Type": "application/json" } });
          }
          if (phase === 2) {
            return Response.json({ version: 2, courses: "not-an-array" });
          }
          return Response.json({
            version: 2,
            courses: [
              {
                id: "c-1",
                rank: 0,
                title: "Valid Course",
                fridgeLabel: "sprout-valid",
                lessons: [
                  { id: "l-1", title: "Lesson 1", order: 1 },
                  { bad: true },
                ],
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      }),
    );

    await expect(loadFridgeCatalog(LIB_ID, { maxAttempts: 2, pollMs: 0 })).rejects.toThrow(
      "Malformed JSON in catalog.json",
    );
    await expect(loadFridgeCatalog(LIB_ID, { maxAttempts: 2, pollMs: 0 })).rejects.toThrow(
      "Malformed Sprout catalog.json",
    );

    // Neither corrupt payload was cached; third attempt succeeds and normalizes missing videos/pdfs.
    const ok = await loadFridgeCatalog(LIB_ID, { maxAttempts: 2, pollMs: 0 });
    expect(ok.catalog.courses).toHaveLength(1);
    expect(ok.catalog.courses[0]?.lessons).toHaveLength(1);
    expect(ok.catalog.courses[0]?.lessons[0]?.videos).toEqual([]);
    expect(ok.catalog.courses[0]?.lessons[0]?.pdfs).toEqual([]);

    expect(() => parseFridgeCatalog(null)).toThrow("Malformed Sprout catalog.json");
    expect(() => parseFridgeCatalog({ courses: [{ bad: true }] })).toThrow("no valid courses found");
  });

  test("rejects corrupt packs.json and non-array corpus JSON without caching bad data", async () => {
    const baseUrl = "https://files.cozycommons.dev/fridge/c/tok_data/";
    let corpusCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/library/${LIB_ID}/ticket`)) {
          return Response.json({ base_url: baseUrl, expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url === `${baseUrl}packs.json`) {
          return Response.json({ wrong: true });
        }
        if (url === `${baseUrl}cantonese.json`) {
          corpusCalls += 1;
          if (corpusCalls === 1) return Response.json({ not: "an array" });
          return Response.json([
            { id: "ok-1", b: 1, t: "唔該", r: "m4 goi1", e: "please", s: "open" },
            { broken: true },
          ]);
        }
        return new Response("Not Found", { status: 404 });
      }),
    );

    await expect(loadFridgePacks(makeLib("sprout-packs"), new Set(), { maxAttempts: 1, pollMs: 0 })).rejects.toThrow(
      "Malformed Fridge packs.json",
    );
    await expect(loadFridgeCorpusLane(makeLib("sprout-corpus"), "cantonese", { maxAttempts: 1, pollMs: 0 })).rejects.toThrow(
      "Malformed Fridge cantonese.json",
    );

    const rows = await loadFridgeCorpusLane(makeLib("sprout-corpus"), "cantonese", { maxAttempts: 1, pollMs: 0 });
    expect(rows).toHaveLength(1);
    expect(searchFridgeCorpus(rows, "cantonese", "please")).toHaveLength(1);
    expect(searchFridgeCorpus(rows, "cantonese", "please", 0)).toEqual([]);
  });

  test("peeks cached tickets synchronously and deduplicates concurrent ticket mints", async () => {
    let ticketCalls = 0;
    const baseUrl = "https://files.cozycommons.dev/fridge/c/tok_dedup/";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith(`/library/${LIB_ID}/ticket`)) {
          ticketCalls += 1;
          return Response.json({ base_url: baseUrl, expires_at: "2099-01-01T00:00:00Z" });
        }
        return new Response("Not Found", { status: 404 });
      }),
    );

    expect(peekFridgeTicket(LIB_ID)).toBeUndefined();
    const [first, second] = await Promise.all([getFridgeTicket(LIB_ID), getFridgeTicket(LIB_ID)]);
    expect(ticketCalls).toBe(1);
    expect(first.base_url).toBe(baseUrl);
    expect(second.base_url).toBe(baseUrl);
    expect(peekFridgeTicket(LIB_ID)?.base_url).toBe(baseUrl);
  });
});

test("titles course libraries without changing other labels", () => {
  expect(libraryTitle("sprout-canto-mando-foundations")).toBe("Sprout Foundations");
  expect(libraryTitle("sprout-pdfs")).toBe("sprout-pdfs");
});
