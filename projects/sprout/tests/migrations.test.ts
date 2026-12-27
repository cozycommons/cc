import { DatabaseSync, type StatementSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { defaultUserPrefs } from "../src/contracts/defaults";
import { runSproutMigrations, sproutMigrations } from "../src/migrations";
import { SproutApp } from "../src/app";
import { sproutIndexes, sproutSchemaStatements, type SproutStorage, type SqlRow, type SqlValue } from "../src/storage";

const TOKEN = "test-token";
const NOW = Date.parse("2026-12-23T00:00:00.000Z");

function database({ migrated = true } = {}) {
  const db = new DatabaseSync(":memory:");
  const inserts = new Map<string, StatementSync>();
  const prepare = (sql: string) => {
    const statement = inserts.get(sql) ?? db.prepare(sql);
    if (sql.startsWith("INSERT")) inserts.set(sql, statement);
    return statement;
  };
  const storage: SproutStorage = {
    query: <T extends SqlRow>(sql: string, ...bindings: SqlValue[]) => prepare(sql).all(...bindings).map((row) => ({ ...row })) as T[],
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
  const load = async (tables: object) => (await call("POST", "/_admin/import", { tables })).status;
  return { storage, call, load };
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

describe("card_texts", () => {
  const texts = (storage: SproutStorage) => storage.query("SELECT card_id, lang, text, reading, notes, audio_ref FROM card_texts ORDER BY card_id, lang");
  const row = (card_id: string, lang: string, text: string, reading = "") => ({ card_id, lang, text, reading, notes: "", audio_ref: null });
  const reads = async ({ call }: ReturnType<typeof database>) => Promise.all(
    ["state", "cards", "words", "graph/progress", "brief", "phrase-packs", "corpus"].map(async (path) => (await call("GET", `/api/sprout/${path}`)).body));

  /** An account as migration 4 left it, with a card of every shape, reviews, known words and a locked day. */
  function shipped() {
    const db = database({ migrated: false });
    const { storage } = db;
    runSproutMigrations(storage, NOW, sproutMigrations.slice(0, 4));
    const at = "2026-12-01T00:00:00.000Z";
    const cards = [["both", "其實", "kei4 sat6", "其實", "qí shí", 3, 9.5], ["canto", "唔該", "m4 goi1", "", "", 1, 2.5], ["mando", "", "", "謝謝", "xiè xie", 0, 1], ["none", "", "", "", "", 0, 1]];
    for (const [id, canto, jyutping, mando, pinyin, reps, stability] of cards) {
      storage.query("INSERT INTO ear_cards VALUES (?, 'custom', '', '', ?, ?, ?, ?, 'meaning', 'note', ?, 5.5, ?, 1, 0, NULL, ?)", id, canto, jyutping, mando, pinyin, stability, reps, at);
    }
    storage.query("INSERT INTO review_logs VALUES ('log', 'both', 3, ?, 0, 'speak')", at);
    storage.query("INSERT INTO known_words VALUES ('cantonese', '唔該', 'm4 goi1', 'tap', ?)", at);
    storage.query("INSERT INTO saved_words (card_id, lane, word, reading, created_at) VALUES ('canto', 'cantonese', '唔該', 'm4 goi1', ?)", at);
    storage.query("INSERT INTO graph_progress VALUES ('char:實', 2, ?)", at);
    storage.query("INSERT INTO level_profiles VALUES ('mandarin', 2, 60, 1, 3, '', ?)", at);
    storage.query("INSERT INTO bite_history (bite_id, day, lane, seen_at) VALUES ('tea', '2026-12-20', 'mandarin', ?)", at);
    storage.query("INSERT INTO solo_days VALUES ('mandarin', '2026-12-20', '[]')");
    storage.query("INSERT INTO course_progress VALUES ('lesson-1', 'course-1', ?)", at);
    return db;
  }

  test("an upgrade copies both languages and changes nothing a learner already had", async () => {
    const db = shipped();
    const { storage } = db;
    const tables = ["ear_cards", "review_logs", "known_words", "saved_words", "graph_progress", "level_profiles", "bite_history", "solo_days", "course_progress"];
    const dump = () => tables.map((table) => storage.query(`SELECT * FROM ${table}`));
    const before = dump();
    runSproutMigrations(storage, NOW);
    runSproutMigrations(storage, NOW + 1);
    expect(dump()).toEqual(before);
    expect(texts(storage)).toEqual([
      row("both", "cantonese", "其實", "kei4 sat6"), row("both", "mandarin", "其實", "qí shí"), row("canto", "cantonese", "唔該", "m4 goi1"), row("mando", "mandarin", "謝謝", "xiè xie"),
    ]);
    const [state, { cards }] = (await reads(db)) as [Record<string, unknown>, { cards: SqlRow[] }];
    expect(cards).toEqual(storage.query("SELECT * FROM ear_cards ORDER BY id"));
    expect(state).toMatchObject({ stats: { total_cards: 4, due_cards: 3, mastered_cards: 1 }, recent_bites: [{ id: "tea", day: "2026-12-20" }], completed_lessons: ["lesson-1"] });
    expect(state.ear_cards).toEqual(expect.arrayContaining(cards));
  });

  const recursion = ["OFF", "ON"].map((mode) => `PRAGMA recursive_triggers = ${mode}`);
  test.each(recursion)("both tables follow every writer, and keep notes and audio: %s", async (pragma) => {
    const { storage, call } = shipped();
    runSproutMigrations(storage, NOW);
    storage.query(pragma);
    storage.query("INSERT INTO card_texts (card_id, lang, text) VALUES ('canto', 'spanish', 'gracias')");
    storage.query("UPDATE card_texts SET text = '乙', notes = 'polite' WHERE card_id = 'canto' AND lang = 'cantonese'");
    storage.query("UPDATE ear_cards SET canto_jyutping = 'jyut6', reps = 5 WHERE id = 'canto'");
    storage.query("INSERT INTO card_texts (card_id, lang, text) VALUES ('canto', 'mandarin', '甲')");
    storage.query("UPDATE card_texts SET text = '丙' WHERE card_id = 'canto' AND lang = 'mandarin'");
    storage.query("UPDATE ear_cards SET canto_trad = '' WHERE id = 'both'");
    storage.query("DELETE FROM card_texts WHERE card_id = 'both'");
    storage.query("DELETE FROM ear_cards WHERE id = 'mando'");
    expect(() => storage.query("UPDATE card_texts SET card_id = 'both'")).toThrow("Insert");
    const cantonese = { ...row("canto", "cantonese", "乙", "jyut6"), notes: "polite" };
    expect(texts(storage)).toEqual([cantonese, row("canto", "mandarin", "丙"), row("canto", "spanish", "gracias")]);
    expect((await call("GET", "/api/sprout/cards")).body).toMatchObject({ cards: [
      { id: "both", canto_trad: "", mando_trad: "" }, { id: "canto", canto_trad: "乙", canto_jyutping: "jyut6", mando_trad: "丙", texts: { cantonese: { text: "乙" } } }, { id: "none" },
    ] });
  });

  const card = (id: string, source_id = "", canto_trad = "甲") => ({ id, source_kind: "custom", source_id, canto_trad, english: "x", due_at: 0, created_at: "" });
  test.each(recursion)("importing a card again, by ID or by source, keeps its texts and orphans nothing: %s", async (pragma) => {
    const { storage, load } = database();
    storage.query(pragma);
    await load({ ear_cards: [card("a", "s")] });
    storage.query("UPDATE card_texts SET notes = 'n', audio_ref = '{}'");
    storage.query("INSERT INTO card_texts VALUES ('a', 'spanish', 'hola', '', 'n', '{}')");
    const kept = texts(storage);
    expect(await load({ ear_cards: [card("a", "s")] })).toBe(200);
    expect(texts(storage)).toEqual(kept);
    expect(await load({ ear_cards: [card("b", "s"), card("a", "t", "乙")], review_logs: [{ id: "log", card_id: "b", rating: 3, reviewed_at: "" }], card_texts: [{ card_id: "b", lang: "cantonese", text: "甲" }] })).toBe(200);
    expect(storage.query("SELECT source_id, canto_trad FROM ear_cards ORDER BY source_id")).toEqual([{ source_id: "s", canto_trad: "甲" }, { source_id: "t", canto_trad: "乙" }]);
    expect(texts(storage)).toEqual(expect.arrayContaining(kept));
    expect(storage.query("SELECT card_id FROM review_logs")).toEqual([{ card_id: "a" }]);
    expect(storage.query("SELECT card_id FROM card_texts WHERE card_id NOT IN (SELECT id FROM ear_cards)")).toEqual([]);
  });

  test("an import with an unknown language, no card or text its card contradicts changes nothing, whichever ID a text names", async () => {
    const { storage, load, call } = database();
    await load({ ear_cards: [card("old"), card("stored", "s")] });
    const before = await call("GET", "/_admin/export");
    const again = (text: SqlRow) => load({ ear_cards: [card("new"), card("moved", "s", "乙")], card_texts: [row("new", "spanish", "hola"), row("stored", "spanish", "sí"), text] });
    for (const bad of [
      row("new", "klingon", "nuqneH"), row("missing", "spanish", "hola"), row("new", "cantonese", "乙"), row("old", "mandarin", "乙"),
      row("stored", "cantonese", "甲"), row("moved", "cantonese", "甲"), row("moved", "spanish", "no"),
    ]) {
      expect(await again(bad), `${bad.card_id} ${bad.text}`).toBe(422);
      expect(await call("GET", "/_admin/export")).toEqual(before);
    }
    expect(await again(row("stored", "cantonese", "乙"))).toBe(200);
    expect(storage.query("SELECT id, canto_trad, lang, text FROM ear_cards JOIN card_texts ON card_id = id WHERE source_id = 's' ORDER BY lang"))
      .toEqual([{ id: "stored", canto_trad: "乙", lang: "cantonese", text: "乙" }, { id: "stored", canto_trad: "乙", lang: "spanish", text: "sí" }]);
  });

  test("a third language is saved, reviewed, exported and deleted like the others", async () => {
    const source = database();
    const audio_ref = { label: "sprout-curriculum", path: "audio/hola.mp3" };
    const made = await source.call("POST", "/api/sprout/cards", { english: "hello", canto_trad: "你好", canto_jyutping: "nei5 hou2", texts: { spanish: { text: "hola", notes: "informal", audio_ref } } });
    const spanish = { text: "hola", reading: "", notes: "informal", audio_ref };
    expect(made).toMatchObject({ status: 201, body: { canto_trad: "你好", mando_trad: "", texts: { spanish } } });
    const plain = await source.call("POST", "/api/sprout/cards", { english: "thanks", mando_trad: "謝謝" });
    expect(plain.body).not.toHaveProperty("texts");
    const dump = await source.call("GET", "/_admin/export");
    const target = database();
    expect((await target.call("POST", "/_admin/import", dump.body)).status).toBe(200);
    expect((await target.call("GET", "/_admin/export")).body).toEqual(dump.body);
    const { id } = made.body as { id: string };
    expect((await target.call("POST", "/api/sprout/review", { card_id: id, rating: 3 })).body).toMatchObject({ card: { reps: 1, texts: { spanish } } });
    expect((await target.call("DELETE", `/api/sprout/cards/${id}`)).status).toBe(200);
    expect(texts(target.storage)).toEqual([row((plain.body as { id: string }).id, "mandarin", "謝謝")]);
  });

  test("a backup from before card_texts fills it, and a full-size one is not too big", async () => {
    const { storage, call } = database();
    const ear_cards = Array.from({ length: 3000 }, (_, i) => ({ id: `card-${i}`, source_kind: "custom", source_id: "", canto_trad: "好", mando_trad: "好", english: "good", due_at: 0, created_at: "" }));
    expect((await call("POST", "/_admin/import", { tables: { ear_cards } })).status).toBe(200);
    expect(storage.query("SELECT COUNT(*) AS n FROM card_texts")).toEqual([{ n: 6000 }]);
    expect((await call("POST", "/_admin/import", (await call("GET", "/_admin/export")).body)).status).toBe(200);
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
