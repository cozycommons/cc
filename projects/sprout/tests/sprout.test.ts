import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { parseConfigFileTextToJson } from "typescript";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { IMMUTABLE_BLOB_CACHE, RELEASE_FORMAT, computeReleaseId } from "@cozy/app/release";
import { scheduleFsrs } from "../src/fsrs";
import { bundleWorker, sproutWorker } from "./runtime";

const USER_A = "10000000-0000-4000-8000-00000000000a";
const USER_B = "10000000-0000-4000-8000-00000000000b";
const MIGRATION_TOKEN = "test-sprout-migration-token";

test("disables public workers.dev and preview URLs in wrangler.jsonc", () => {
  const contents = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const parsed = parseConfigFileTextToJson("wrangler.jsonc", contents);
  expect(parsed.error).toBeUndefined();
  const config: unknown = parsed.config;
  assert.ok(config && typeof config === "object");
  expect(config).toMatchObject({
    name: "sprout",
    workers_dev: false,
    preview_urls: false,
  });
});

test("FSRS scheduling grows interval on Good/Easy and resets on Again", () => {
  const now = 1_700_000_000_000;
  const firstGood = scheduleFsrs({ stability: 1, difficulty: 5, reps: 0, lapses: 0 }, 3, now);
  expect(firstGood.reps).toBe(1);
  expect(firstGood.interval_days).toBeGreaterThanOrEqual(1);

  const secondEasy = scheduleFsrs(firstGood, 4, now);
  expect(secondEasy.reps).toBe(2);
  expect(secondEasy.interval_days).toBeGreaterThan(firstGood.interval_days);

  const lapsed = scheduleFsrs(secondEasy, 1, now);
  expect(lapsed.reps).toBe(0);
  expect(lapsed.lapses).toBe(1);
  expect(lapsed.interval_days).toBeLessThan(0.1);
});

describe("Sprout Worker + per-user SQLite Durable Object", () => {
  let runtime: Miniflare;

  beforeAll(async () => {
    runtime = new Miniflare({
      cf: false,
      workers: [sproutWorker(await bundleWorker("src/worker.ts"), { MIGRATION_TOKEN })],
    });
    await runtime.ready;
  }, 20_000);

  afterAll(async () => {
    await runtime?.dispose();
  });

  function req(
    path: string,
    opts: {
      method?: string;
      user?: string | null;
      headers?: Record<string, string>;
      body?: unknown;
    } = {},
  ) {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.user) headers["X-Commons-App-User"] = opts.user;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    return runtime.dispatchFetch(new URL(path, "https://sprout.test"), {
      method: opts.method ?? "GET",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  }

  test("bite history keeps the last day and the feedback, and travels with an export", async () => {
    const user = "10000000-0000-4000-8000-0000000000b1";
    const seen = (body: Record<string, unknown>) => req("/api/sprout/bites/seen", { method: "POST", user, body: { lane: "mandarin", ...body } });
    for (const day of ["2026-12-20", "2026-12-24"]) expect((await seen({ bite_id: "noodles", day })).status).toBe(200);
    await seen({ bite_id: "noodles", day: "2026-12-24", feedback: "too_hard" });
    await seen({ bite_id: "noodles", day: "2026-12-24" });
    await seen({ bite_id: "tea", day: "2026-12-22", feedback: "again" });
    expect((await seen({ bite_id: "tea", day: "2026-12-22", feedback: "meh" })).status).toBe(422);
    expect((await seen({ bite_id: "tea", day: "today" })).status).toBe(422);
    const state = (await (await req("/api/sprout/state", { user })).json()) as { recent_bites: unknown };
    expect(state.recent_bites).toEqual([{ id: "noodles", day: "2026-12-24" }, { id: "tea", day: "2026-12-22" }]);
    const headers = { Authorization: `Bearer ${MIGRATION_TOKEN}`, "X-Migration-User": user };
    const { tables } = (await (await req("/_admin/export", { headers })).json()) as { tables: { bite_history: { feedback: string | null }[] } };
    expect(tables.bite_history.map(({ feedback }) => feedback).sort()).toEqual(["again", "too_hard", null].sort());
  });

  test("the first device picks a solo learner's bites for the day, per lane and per day", async () => {
    const bites = (id: string) => [1, 2, 3].map((slot) => ({ slot, biteId: `${id}-${slot}`, title: id }));
    const pick = async (id: string, lane = "mandarin", day = "2026-12-27", user = "10000000-0000-4000-8000-0000000000b2") =>
      ((await (await req("/api/sprout/bites/day", { method: "POST", user, body: { lane, day, bites: bites(id) } })).json()) as { bites: unknown }).bites;
    expect(await Promise.all([pick("phone"), pick("laptop")])).toEqual([bites("phone"), bites("phone")]);
    expect(await pick("laptop", "cantonese")).toEqual(bites("laptop"));
    expect(await pick("laptop", "mandarin", "2026-12-28")).toEqual(bites("laptop"));
    expect(await pick("laptop", "mandarin", "2026-12-27", "10000000-0000-4000-8000-0000000000b3")).toEqual(bites("laptop"));
  });

  test("a third language goes through words, phrases, tutor notes, levels and bites, and unknown ones are refused", async () => {
    const user = "10000000-0000-4000-8000-0000000000b4";
    const send = async (path: string, body: unknown, method = "POST") => {
      const response = await req(`/api/sprout/${path}`, { method, user, body });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const word = { lane: "spanish", word: "café", reading: "", clip_id: "", line_id: "", word_id: "", line_text: "", line_english: "", clip_audio_ref: null, english: "coffee" };
    const bites = [1, 2, 3].map((slot) => ({ slot, biteId: `cafe-${slot}`, title: "Café" }));
    const requests: [string, Record<string, unknown>, string?][] = [
      ["cards", { english: "hello", texts: { spanish: { text: "hola" } } }],
      ["words", word],
      ["corpus/ingest", { items: [{ language: "spanish", text: "¿Cuánto cuesta?", english: "How much is it?" }], add_to_review: true }],
      ["tutor", { lane: "spanish", title: "Class", raw_notes: "- Buenos días\n- 123", add_to_review: true }],
      ["level-set", { lane: "spanish", ear_band: 2, tone_score: 0, read_band: 1, speak_band: 1 }],
      ["bites/day", { lane: "spanish", day: "2026-12-27", bites }],
      ["bites/seen", { lane: "spanish", day: "2026-12-27", bite_id: "cafe-1" }],
    ];
    for (const [path, body] of requests) {
      const refused = JSON.parse(JSON.stringify(body).replaceAll("spanish", "klingon")) as unknown;
      expect((await send(path, refused)).status, path).toBe(422);
      expect((await send(path, body)).status, path).toBeLessThan(300);
    }
    expect((await send("prefs", { primary_lane: "spanish" }, "PATCH")).status).toBe(422);

    const state = (await (await req("/api/sprout/state", { user })).json()) as { ear_cards: { id: string; canto_trad: string; mando_trad: string; texts: { spanish: { text: string } } }[]; level_profiles: object };
    expect(state.ear_cards.map(({ texts }) => texts.spanish.text).sort()).toEqual(["Buenos días", "café", "hola", "¿Cuánto cuesta?"]);
    expect(new Set(state.ear_cards.flatMap(({ canto_trad, mando_trad }) => [canto_trad, mando_trad]))).toEqual(new Set([""]));
    expect(state.level_profiles).toMatchObject({ spanish: { ear_band: 2 } });
    const found = (await (await req("/api/sprout/corpus?language=spanish", { user })).json()) as { total: number };
    expect(found.total).toBe(2);
    expect((await req(`/api/sprout/cards/${state.ear_cards[0].id}`, { method: "DELETE", user })).status).toBe(200);
    const { cards } = (await (await req("/api/sprout/cards", { user })).json()) as { cards: unknown[] };
    expect(cards).toHaveLength(3);
  });

  test("serves /health and fails closed on missing or invalid X-Commons-App-User", async () => {
    const health = await req("/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", app: "sprout" });

    expect((await req("/api/sprout/state")).status).toBe(401);
    expect((await req("/api/sprout/state", { user: "not-a-uuid" })).status).toBe(503);
    expect(
      (
        await req("/api/sprout/state", {
          user: USER_A,
          headers: { "X-Sprout-Account": USER_B },
        })
      ).status,
    ).toBe(401);
  });

  test("isolates Durable Object state per user and runs core Phrase Pack, Review, Level-Set, Corpus & Brief flows", async () => {
    const healthA = await req("/api/sprout/health", { user: USER_A });
    expect(healthA.status).toBe(200);
    expect(await healthA.json()).toMatchObject({ status: "ok", user_id: USER_A });

    const packsRes = await req("/api/sprout/phrase-packs", { user: USER_A });
    expect(packsRes.status).toBe(200);
    const packsBody = (await packsRes.json()) as {
      portability: string;
      packs: { id: string; level: string; items: { id: string }[] }[];
    };
    expect(packsBody.portability).toBe("open-cc-by");
    expect(packsBody.packs.length).toBe(8);

    const imp1 = await req("/api/sprout/phrase-packs/import", {
      method: "POST",
      user: USER_A,
      body: { pack_id: packsBody.packs[0].id },
    });
    expect(imp1.status).toBe(200);
    expect(await imp1.json()).toMatchObject({ inserted: 6, skipped: 0 });

    const imp2 = await req("/api/sprout/phrase-packs/import", {
      method: "POST",
      user: USER_A,
      body: { pack_id: packsBody.packs[0].id },
    });
    expect(await imp2.json()).toMatchObject({ inserted: 0, skipped: 6 });

    const stateB = await (await req("/api/sprout/state", { user: USER_B })).json() as {
      stats: { total_cards: number };
    };
    expect(stateB.stats.total_cards).toBe(0);

    const stateA = await (await req("/api/sprout/state", { user: USER_A })).json() as {
      ear_cards: { id: string; bridge_note: string }[];
      stats: { total_cards: number };
    };
    expect(stateA.stats.total_cards).toBe(6);
    expect(stateA.ear_cards.every((c) => !c.bridge_note.includes("[object Object]"))).toBe(true);
    expect(stateA.ear_cards.some((c) => c.bridge_note.length > 0)).toBe(true);

    const reviewRes = await req("/api/sprout/review", {
      method: "POST",
      user: USER_A,
      body: { card_id: stateA.ear_cards[0].id, rating: 3 },
    });
    expect(reviewRes.status).toBe(200);
    expect(await reviewRes.json()).toMatchObject({ interval_days: 1 });

    const levelRes = await req("/api/sprout/level-set", {
      method: "POST",
      user: USER_A,
      body: {
        lane: "cantonese",
        ear_band: 2,
        tone_score: 78.5,
        read_band: 1,
        speak_band: 2,
        summary: "Comfortable on errands",
      },
    });
    expect(levelRes.status).toBe(200);
    expect(await levelRes.json()).toMatchObject({ lane: "cantonese", ear_band: 2, tone_score: 78.5 });

    const ingestRes = await req("/api/sprout/corpus/ingest", {
      method: "POST",
      user: USER_A,
      body: {
        items: [
          {
            language: "cantonese",
            text: "唔該借借",
            reading: "m4 goi1 ze3 ze3",
            english: "Excuse me, coming through",
            source_label: "voice-chat",
          },
        ],
        add_to_review: true,
      },
    });
    expect(ingestRes.status).toBe(200);
    expect(await ingestRes.json()).toEqual({ inserted: 1, duplicates: 0, cards_added: 1 });

    const searchRes = await req("/api/sprout/corpus?q=%E5%94%94%E8%A9%B2&include_open=1", {
      user: USER_A,
    });
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as { items: { text: string }[]; open_matches: unknown[] };
    expect(searchBody.items[0]?.text).toBe("唔該借借");

    const tutorRes = await req("/api/sprout/tutor", {
      method: "POST",
      user: USER_A,
      body: {
        lane: "cantonese",
        title: "Coffee chat",
        raw_notes: "1. 一杯凍檸茶少甜\n2. 唔使飲管",
      },
    });
    expect(tutorRes.status).toBe(201);
    expect(await tutorRes.json()).toMatchObject({ extracted_lines: 2, ingested: 2 });

    const briefRes = await req("/api/sprout/brief", { user: USER_A });
    expect(briefRes.status).toBe(200);
    const brief = (await briefRes.json()) as { markdown: string };
    expect(brief.markdown).toContain("Ear L2");
    expect(brief.markdown).toContain("Coffee chat");

    const progAdd = await req("/api/sprout/course-progress", {
      method: "POST",
      user: USER_A,
      body: { lesson_id: "lesson-1", course_id: "course-foundations", completed: true },
    });
    expect(progAdd.status).toBe(200);
    expect(await progAdd.json()).toMatchObject({
      lesson_id: "lesson-1",
      completed: true,
      completed_lessons: ["lesson-1"],
    });

    const stateAfterProg = (await (await req("/api/sprout/state", { user: USER_A })).json()) as {
      completed_lessons: string[];
      stats: { completed_lessons: number };
    };
    expect(stateAfterProg.completed_lessons).toEqual(["lesson-1"]);
    expect(stateAfterProg.stats.completed_lessons).toBe(1);

    const stateBAfterProg = (await (await req("/api/sprout/state", { user: USER_B })).json()) as {
      completed_lessons: string[];
    };
    expect(stateBAfterProg.completed_lessons).toEqual([]);

    const progDel = await req("/api/sprout/course-progress", {
      method: "POST",
      user: USER_A,
      body: { lesson_id: "lesson-1", course_id: "course-foundations", completed: false },
    });
    expect(progDel.status).toBe(200);
    expect(await progDel.json()).toMatchObject({ completed: false, completed_lessons: [] });
  });

  test("validates local_plugin_url protocol safely and handles malformed path encoding", async () => {
    const okHttps = await req("/api/sprout/prefs", {
      method: "PATCH",
      user: USER_A,
      body: { local_plugin_url: "https://sprout.example.test:8445" },
    });
    expect(okHttps.status).toBe(200);

    const okLocal = await req("/api/sprout/prefs", {
      method: "PATCH",
      user: USER_A,
      body: { local_plugin_url: "http://localhost:8445" },
    });
    expect(okLocal.status).toBe(200);

    const badJs = await req("/api/sprout/prefs", {
      method: "PATCH",
      user: USER_A,
      body: { local_plugin_url: "javascript:alert(1)" },
    });
    expect(badJs.status).toBe(422);

    const badCreds = await req("/api/sprout/prefs", {
      method: "PATCH",
      user: USER_A,
      body: { local_plugin_url: "https://user:pass@sprout.example.test:8445" },
    });
    expect(badCreds.status).toBe(422);

    const badHttp = await req("/api/sprout/prefs", {
      method: "PATCH",
      user: USER_A,
      body: { local_plugin_url: "http://evil.example" },
    });
    expect(badHttp.status).toBe(422);

    const badPercent = await req("/api/sprout/cards/%E0%A4%A", {
      method: "DELETE",
      user: USER_A,
    });
    expect(badPercent.status).toBe(400);
  });

  test("gates direct DO SQL strictly to X-Commons-App-Caller: mcp and returns PITR bookmarks", async () => {
    const blocked = await req("/api/sprout/sql", {
      method: "POST",
      user: USER_A,
      body: { sql: "SELECT COUNT(*) AS n FROM ear_cards", mode: "read" },
    });
    expect(blocked.status).toBe(404);

    const readOk = await req("/api/sprout/sql", {
      method: "POST",
      user: USER_A,
      headers: { "X-Commons-App-Caller": "mcp" },
      body: { sql: "SELECT COUNT(*) AS n FROM ear_cards", mode: "read" },
    });
    expect(readOk.status).toBe(200);
    expect(await readOk.json()).toMatchObject({ mode: "read", row_count: 1 });

    const multiBlocked = await req("/api/sprout/sql", {
      method: "POST",
      user: USER_A,
      headers: { "X-Commons-App-Caller": "mcp" },
      body: { sql: "SELECT 1; DROP TABLE ear_cards", mode: "read" },
    });
    expect(multiBlocked.status).toBe(422);

    const writeOk = await req("/api/sprout/sql", {
      method: "POST",
      user: USER_A,
      headers: { "X-Commons-App-Caller": "mcp" },
      body: {
        sql: "UPDATE learner_prefs SET script_mode = ? WHERE id = 1",
        params: ["traditional"],
        mode: "write",
      },
    });
    expect(writeOk.status).toBe(200);
    const writeBody = (await writeOk.json()) as { mode: string; bookmark: string };
    expect(writeBody.mode).toBe("write");
    expect(typeof writeBody.bookmark).toBe("string");
  });

  test("gates /_admin/export and /_admin/import behind MIGRATION_TOKEN", async () => {
    const noToken = await req("/_admin/export", { headers: { "X-Migration-User": USER_A } });
    expect(noToken.status).toBe(404);

    const exported = await req("/_admin/export", {
      headers: {
        Authorization: `Bearer ${MIGRATION_TOKEN}`,
        "X-Migration-User": USER_A,
      },
    });
    expect(exported.status).toBe(200);
    const dump = (await exported.json()) as { version: number; tables: Record<string, unknown[]> };
    expect(dump.version).toBe(1);
    expect(dump.tables.ear_cards.length).toBeGreaterThan(0);

    const imported = await req("/_admin/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${MIGRATION_TOKEN}`,
        "X-Migration-User": USER_B,
      },
      body: dump,
    });
    expect(imported.status).toBe(200);

    const stateB = (await (await req("/api/sprout/state", { user: USER_B })).json()) as {
      stats: { total_cards: number };
    };
    expect(stateB.stats.total_cards).toBe(dump.tables.ear_cards.length);
  });

  test("validates course_progress strictly, preserves idempotency, and round-trips bulk progress through export/import", async () => {
    const USER_C = "10000000-0000-4000-8000-00000000000c";
    const USER_D = "10000000-0000-4000-8000-00000000000d";

    // Reject empty/whitespace, control characters, overlong IDs, extra fields, and bad types.
    expect(
      (
        await req("/api/sprout/course-progress", {
          method: "POST",
          user: USER_C,
          body: { lesson_id: "   ", course_id: "course-1", completed: true },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await req("/api/sprout/course-progress", {
          method: "POST",
          user: USER_C,
          body: { lesson_id: "l-1\u0000evil", course_id: "course-1", completed: true },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await req("/api/sprout/course-progress", {
          method: "POST",
          user: USER_C,
          body: { lesson_id: "l-1", course_id: "c\n1", completed: true },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await req("/api/sprout/course-progress", {
          method: "POST",
          user: USER_C,
          body: { lesson_id: "x".repeat(129), course_id: "course-1", completed: true },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await req("/api/sprout/course-progress", {
          method: "POST",
          user: USER_C,
          body: { lesson_id: "l-1", course_id: "course-1", completed: "yes" },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await req("/api/sprout/course-progress", {
          method: "POST",
          user: USER_C,
          body: { lesson_id: "l-1", course_id: "course-1", completed: true, extra: 1 },
        })
      ).status,
    ).toBe(422);

    // Idempotent delete on nonexistent lesson succeeds cleanly.
    const delMissing = await req("/api/sprout/course-progress", {
      method: "POST",
      user: USER_C,
      body: { lesson_id: "never-completed", course_id: "course-1", completed: false },
    });
    expect(delMissing.status).toBe(200);
    expect(await delMissing.json()).toMatchObject({ completed: false, completed_lessons: [] });

    // Trims whitespace and keeps original completed_at + order on repeated completed: true.
    const firstAdd = await req("/api/sprout/course-progress", {
      method: "POST",
      user: USER_C,
      body: { lesson_id: "  l-01  ", course_id: "  course-alpha  ", completed: true },
    });
    expect(firstAdd.status).toBe(200);
    expect(await firstAdd.json()).toMatchObject({
      lesson_id: "l-01",
      course_id: "course-alpha",
      completed: true,
      completed_lessons: ["l-01"],
    });

    const expBefore = (await (
      await req("/_admin/export", {
        headers: { Authorization: `Bearer ${MIGRATION_TOKEN}`, "X-Migration-User": USER_C },
      })
    ).json()) as { tables: { course_progress: Array<{ lesson_id: string; course_id: string; completed_at: string }> } };
    const originalTimestamp = expBefore.tables.course_progress[0]?.completed_at;
    expect(originalTimestamp).toBeTruthy();

    // Add 24 more lessons across two courses to exercise bulk round-trip.
    for (let i = 2; i <= 25; i++) {
      const lessonId = `l-${String(i).padStart(2, "0")}`;
      const courseId = i <= 12 ? "course-alpha" : "course-beta";
      const res = await req("/api/sprout/course-progress", {
        method: "POST",
        user: USER_C,
        body: { lesson_id: lessonId, course_id: courseId, completed: true },
      });
      expect(res.status).toBe(200);
    }

    // Re-marking l-01 complete is idempotent and keeps its original completed_at and first position.
    const repeatFirst = await req("/api/sprout/course-progress", {
      method: "POST",
      user: USER_C,
      body: { lesson_id: "l-01", course_id: "course-alpha-renamed", completed: true },
    });
    expect(repeatFirst.status).toBe(200);
    const repeatBody = (await repeatFirst.json()) as { completed_lessons: string[] };
    expect(repeatBody.completed_lessons).toHaveLength(25);
    expect(repeatBody.completed_lessons[0]).toBe("l-01");

    // Export User C and verify course_progress rows are intact.
    const exportRes = await req("/_admin/export", {
      headers: { Authorization: `Bearer ${MIGRATION_TOKEN}`, "X-Migration-User": USER_C },
    });
    expect(exportRes.status).toBe(200);
    const dump = (await exportRes.json()) as {
      version: number;
      tables: {
        course_progress: Array<{ lesson_id: string; course_id: string; completed_at: string }>;
        [key: string]: unknown[];
      };
    };
    expect(dump.tables.course_progress).toHaveLength(25);
    expect(dump.tables.course_progress[0]).toEqual({
      lesson_id: "l-01",
      course_id: "course-alpha-renamed",
      completed_at: originalTimestamp,
    });

    // Import into User D and verify exact round-trip preservation.
    const importRes = await req("/_admin/import", {
      method: "POST",
      headers: { Authorization: `Bearer ${MIGRATION_TOKEN}`, "X-Migration-User": USER_D },
      body: dump,
    });
    expect(importRes.status).toBe(200);
    expect(await importRes.json()).toMatchObject({ imported: { course_progress: 25 } });

    const stateD = (await (await req("/api/sprout/state", { user: USER_D })).json()) as {
      completed_lessons: string[];
      stats: { completed_lessons: number };
    };
    expect(stateD.stats.completed_lessons).toBe(25);
    expect(stateD.completed_lessons).toEqual(repeatBody.completed_lessons);

    // Re-importing the same dump into User D is idempotent.
    const reimportRes = await req("/_admin/import", {
      method: "POST",
      headers: { Authorization: `Bearer ${MIGRATION_TOKEN}`, "X-Migration-User": USER_D },
      body: dump,
    });
    expect(reimportRes.status).toBe(200);
    const stateDAfter = (await (await req("/api/sprout/state", { user: USER_D })).json()) as {
      completed_lessons: string[];
    };
    expect(stateDAfter.completed_lessons).toEqual(repeatBody.completed_lessons);

    // Reject malformed course_progress imports atomically without altering existing rows.
    const badTableType = await req("/_admin/import", {
      method: "POST",
      headers: { Authorization: `Bearer ${MIGRATION_TOKEN}`, "X-Migration-User": USER_D },
      body: { version: 1, tables: { course_progress: "not-an-array" } },
    });
    expect(badTableType.status).toBe(422);

    const badRowPayload = await req("/_admin/import", {
      method: "POST",
      headers: { Authorization: `Bearer ${MIGRATION_TOKEN}`, "X-Migration-User": USER_D },
      body: {
        version: 1,
        tables: {
          course_progress: [
            { lesson_id: "l-99", course_id: "course-ok", completed_at: "2026-12-18T00:00:00.000Z" },
            { lesson_id: "   ", course_id: "course-bad", completed_at: "2026-12-18T00:00:00.000Z" },
          ],
        },
      },
    });
    expect(badRowPayload.status).toBe(422);

    const stateDUnchanged = (await (await req("/api/sprout/state", { user: USER_D })).json()) as {
      completed_lessons: string[];
    };
    expect(stateDUnchanged.completed_lessons).toEqual(repeatBody.completed_lessons);
    expect(stateDUnchanged.completed_lessons).not.toContain("l-99");
  });

  test("serves published R2 release manifests and immutable Range-capable audio clips behind auth", async () => {
    const unauth = await req("/api/release/live");
    expect(unauth.status).toBe(401);

    const emptyRelease = await req("/api/release/live", { user: USER_A });
    expect(emptyRelease.status).toBe(404);

    const clipBytes = new TextEncoder().encode("ID3-fake-cantonese-clip");
    const clipSha = "a".repeat(64);
    const manifest = {
      format: RELEASE_FORMAT,
      app: "sprout",
      channel: "live",
      note: "private clip test",
      files: {
        "audio/yue/0001.mp3": {
          sha256: clipSha,
          bytes: clipBytes.byteLength,
          type: "audio/mpeg",
          tier: "r2" as const,
        },
      },
      data: {
        packs: [
          {
            id: "priv-l1",
            level: "L1",
            title: "Private Dim Sum",
            items: [
              {
                id: "p1",
                canto_trad: "唔該埋單",
                canto_jyutping: "m4 goi1 maai4 daan1",
                mando_trad: "不好意思結帳",
                mando_pinyin: "bù hǎo yì si jié zhàng",
                english: "Check please",
                audio: { yue: "audio/yue/0001.mp3" },
              },
            ],
          },
        ],
      },
    };
    const relId = await computeReleaseId(manifest);
    const bucket = await runtime.getR2Bucket("BLOBS");
    await bucket.put(`app/${clipSha}`, clipBytes, { httpMetadata: { contentType: "audio/mpeg" } });
    await bucket.put(`releases/${relId}.json`, JSON.stringify(manifest), {
      httpMetadata: { contentType: "application/json" },
    });
    await bucket.put(
      "channels/live.json",
      JSON.stringify({
        format: "cozy-channel/1",
        release: relId,
        history: [{ release: relId, activated_at: "2026-12-15T00:00:00Z" }],
      }),
      { httpMetadata: { contentType: "application/json" } },
    );

    const relRes = await req("/api/release/live", { user: USER_A });
    expect(relRes.status).toBe(200);
    expect(relRes.headers.get("cache-control")).toBe("private, no-store");
    expect(await relRes.json()).toMatchObject({ release: relId, channel: "live" });

    const rangeRes = await req(`/api/blobs/app/${clipSha}`, {
      user: USER_A,
      headers: { Range: "bytes=0-2" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("cache-control")).toBe(IMMUTABLE_BLOB_CACHE);
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-2/${clipBytes.byteLength}`);
    expect(rangeRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(rangeRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(await rangeRes.text()).toBe("ID3");
  });
});
