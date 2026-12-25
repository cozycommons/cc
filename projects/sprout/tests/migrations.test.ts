import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { defaultUserPrefs } from "../src/contracts/defaults";
import { runSproutMigrations, sproutMigrations } from "../src/migrations";
import { SproutApp } from "../src/app";
import { sproutIndexes, sproutSchemaStatements, type SproutStorage, type SqlRow, type SqlValue } from "../src/storage";

const TOKEN = "test-token";
const NOW = Date.parse("2026-12-23T00:00:00.000Z");

function database({ migrated = true } = {}) {
  const db = new DatabaseSync(":memory:");
  const storage: SproutStorage = {
    query: <T extends SqlRow>(sql: string, ...bindings: SqlValue[]) => db.prepare(sql).all(...bindings).map((row) => ({ ...row })) as T[],
    transaction(callback) {
      db.exec("BEGIN");
      try {
        const result = callback();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  for (const statement of [...sproutSchemaStatements, ...sproutIndexes]) storage.query(statement);
  if (migrated) runSproutMigrations(storage, NOW);
  const app = new SproutApp(storage, TOKEN, () => NOW);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.fetch(
      new Request(`https://sprout.test${path}`, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  return { storage, call };
}

function seedOldAccount(storage: SproutStorage) {
  storage.query(
    `INSERT INTO ear_cards (id, source_kind, source_id, canto_trad, english, due_at, created_at)
     VALUES ('card-1', 'custom', '', '其實', 'actually', 0, '2026-01-01T00:00:00.000Z')`,
  );
  storage.query("INSERT INTO review_logs (id, card_id, rating, reviewed_at) VALUES ('log-1', 'card-1', 3, '2026-01-02T00:00:00.000Z')");
  for (const n of [1, 2, 3]) {
    storage.query("INSERT INTO course_progress VALUES (?, 'course-1', ?)", `lesson-${n}`, `2026-01-0${n}T00:00:00.000Z`);
  }
}

const progressOf = (storage: SproutStorage) => storage.query("SELECT * FROM course_progress ORDER BY lesson_id");

describe("migrations", () => {
  test("upgrade an existing account once and leave course_progress and history alone", () => {
    const { storage } = database({ migrated: false });
    seedOldAccount(storage);
    const before = { progress: progressOf(storage), cards: storage.query("SELECT * FROM ear_cards") };

    runSproutMigrations(storage, NOW);
    runSproutMigrations(storage, NOW + 1);

    expect(progressOf(storage)).toEqual(before.progress);
    expect(storage.query("SELECT * FROM ear_cards")).toEqual(before.cards);
    expect(storage.query("SELECT * FROM review_logs")).toEqual([
      { id: "log-1", card_id: "card-1", rating: 3, reviewed_at: "2026-01-02T00:00:00.000Z", hint: 0, mode: "flip" },
    ]);
    expect(storage.query("SELECT id, applied_at FROM _sprout_migrations ORDER BY id")).toEqual(
      sproutMigrations.map(({ id }) => ({ id, applied_at: "2026-12-23T00:00:00.000Z" })),
    );
  });

  test("run over new tables that already exist", () => {
    const { storage } = database({ migrated: false });
    for (const statement of sproutMigrations[0].statements) storage.query(statement);
    storage.query("INSERT INTO known_words VALUES ('cantonese', '其實', 'kei4 sat6', 'tap', '2026-12-20T00:00:00.000Z')");
    expect(() => runSproutMigrations(storage, NOW)).not.toThrow();
    expect(storage.query("SELECT word FROM known_words")).toEqual([{ word: "其實" }]);
  });

  test("roll back a failed migration and refuse a renamed one", () => {
    const { storage } = database();
    const next = { id: 99, name: "broken", statements: ["CREATE TABLE half_done (id INTEGER)", "NOT SQL"] };
    expect(() => runSproutMigrations(storage, NOW, [...sproutMigrations, next])).toThrow();
    expect(storage.query("SELECT name FROM sqlite_master WHERE name = 'half_done'")).toEqual([]);
    expect(() => runSproutMigrations(storage, NOW, [{ id: 1, name: "renamed", statements: [] }])).toThrow("Append a migration");
  });
});

describe("backups", () => {
  test("import a backup made before the new tables and columns existed", async () => {
    const { storage, call } = database();
    const old = {
      version: 1,
      tables: {
        review_logs: [{ id: "log-1", card_id: "card-1", rating: 3, reviewed_at: "2026-01-02T00:00:00.000Z" }],
        course_progress: [{ lesson_id: "lesson-1", course_id: "course-1", completed_at: "2026-01-01T00:00:00.000Z" }],
      },
    };
    expect(await call("POST", "/_admin/import", old)).toEqual({
      status: 200,
      body: { imported: { review_logs: 1, course_progress: 1 } },
    });
    expect(storage.query("SELECT hint, mode FROM review_logs")).toEqual([{ hint: 0, mode: "flip" }]);
    expect(progressOf(storage)).toEqual(old.tables.course_progress);
  });

  test("still reject a row that is missing a required column", async () => {
    const { storage, call } = database();
    const { status } = await call("POST", "/_admin/import", {
      tables: { review_logs: [{ id: "log-1", rating: 3, reviewed_at: "2026-01-02T00:00:00.000Z" }] },
    });
    expect(status).toBe(422);
    expect(storage.query("SELECT * FROM review_logs")).toEqual([]);
  });

  test("round-trip every new table", async () => {
    const source = database();
    const at = "2026-12-23T00:00:00.000Z";
    const audio = JSON.stringify({ label: "sprout-watch-feed", path: "clips/a/line-l1.m4a" });
    seedOldAccount(source.storage);
    source.storage.query("INSERT INTO known_words VALUES ('cantonese', '其實', 'kei4 sat6', 'tap', ?)", at);
    source.storage.query("INSERT INTO saved_words VALUES ('card-1', 'cantonese', '其實', 'kei4 sat6', 'a', 'l1', 'l1w1', 'x', 'y', ?, 'trick', ?)", audio, at);
    source.storage.query("INSERT INTO saved_lines VALUES ('a', 'l1', 'cantonese', 'x', 'y', NULL, ?)", at);
    source.storage.query("INSERT INTO my_tables VALUES ('t-1', 'Family', ?)", at);
    source.storage.query("INSERT INTO graph_progress VALUES ('char:實', 2, ?)", at);
    await source.call("PATCH", "/api/sprout/user-prefs", { focus_node_ids: ["char:實"], avatar_id: "frog", journey_marks: { "aha-moments": "known" } });

    const dump = await source.call("GET", "/_admin/export");
    const target = database();
    expect((await target.call("POST", "/_admin/import", dump.body)).status).toBe(200);
    expect((await target.call("GET", "/_admin/export")).body).toEqual(dump.body);
  });
});

test("deleting a card removes its saved word", async () => {
  const { storage, call } = database();
  seedOldAccount(storage);
  storage.query("INSERT INTO saved_words (card_id, lane, word, reading, created_at) VALUES ('card-1', 'cantonese', '其實', 'kei4 sat6', '')");
  expect((await call("DELETE", "/api/sprout/cards/card-1")).status).toBe(200);
  expect(storage.query("SELECT * FROM saved_words")).toEqual([]);
  expect(progressOf(storage)).toHaveLength(3);
});

test("reviews record the hint and the mode", async () => {
  const { storage, call } = database();
  seedOldAccount(storage);
  expect((await call("POST", "/api/sprout/review", { card_id: "card-1", rating: 3, hint: true, mode: "speak" })).status).toBe(200);
  expect((await call("POST", "/api/sprout/review", { card_id: "card-1", rating: 3 })).status).toBe(200);
  expect(storage.query("SELECT hint, mode FROM review_logs WHERE id != 'log-1' ORDER BY hint")).toEqual([
    { hint: 0, mode: "flip" },
    { hint: 1, mode: "speak" },
  ]);
});

describe("user-prefs", () => {
  const path = "/api/sprout/user-prefs";

  test("start at the defaults, merge patches and reject bad values", async () => {
    const { call } = database();
    expect(await call("GET", path)).toEqual({ status: 200, body: defaultUserPrefs });
    await call("PATCH", path, { strictness: "gentle", display_opts: { textStep: 3 }, voice_ref: { medianHz: 200, p10Hz: 150, p90Hz: 260 } });
    const patched = await call("PATCH", path, { reading_mode: "reading", onboarding_completed: true, avatar_id: "shiba", journey_marks: { "order-food": "skipped" } });
    expect(patched).toEqual({
      status: 200,
      body: {
        ...defaultUserPrefs,
        strictness: "gentle",
        reading_mode: "reading",
        onboarding_completed: true,
        avatar_id: "shiba",
        journey_marks: { "order-food": "skipped" },
        display_opts: { ...defaultUserPrefs.display_opts, textStep: 3 },
        voice_ref: { medianHz: 200, p10Hz: 150, p90Hz: 260 },
        updated_at: "2026-12-23T00:00:00.000Z",
      },
    });
    expect(await call("GET", path)).toEqual(patched);
    expect((await call("PATCH", path, { strictness: "brutal" })).status).toBe(422);
    expect((await call("PATCH", path, { surprise: 1 })).status).toBe(422);
    expect((await call("PATCH", path, { avatar_id: "dragon" })).status).toBe(422);
    expect((await call("PATCH", path, { journey_marks: { "aha-moments": "maybe" } })).status).toBe(422);
  });

  test("fall back field by field when a stored value is not readable", async () => {
    const { storage, call } = database();
    storage.query("INSERT INTO user_prefs (id, strictness, display_opts, voice_ref, focus_node_ids, avatar_id, journey_marks, updated_at) VALUES (1, 'strict', 'nope', '{}', '[1]', 'dragon', '[]', '')");
    expect((await call("GET", path)).body).toEqual({ ...defaultUserPrefs, strictness: "strict", updated_at: "" });
  });
});

test("every feature route is implemented and an offline coach has its own error", async () => {
  const { call } = database();
  for (const [method, path] of [
    ["GET", "/words"],
    ["GET", "/user-prefs"],
    ["PUT", "/known-words"],
    ["POST", "/saved-lines"],
    ["GET", "/tables"],
    ["POST", "/tables/join"],
    ["GET", "/graph/progress"],
    ["GET", "/graph/focus"],
    ["POST", "/graph/node-event"],
    ["GET", "/speech/status"],
  ]) {
    const { status } = await call(method, `/api/sprout${path}`, method === "GET" ? undefined : {});
    expect([200, 422, 503], `${method} ${path} answered ${status}`).toContain(status);
  }
  expect(await call("GET", "/api/sprout/speech/status")).toEqual({ status: 200, body: { online: false } });
  expect(await call("POST", "/api/sprout/speech/score", {})).toEqual({ status: 503, body: { detail: "coach_offline" } });
  expect((await call("GET", "/api/sprout/wordsmith")).status).toBe(404);
});
