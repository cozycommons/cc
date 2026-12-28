import { createHash } from "node:crypto";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { learnerTables } from "../src/storage";
import { backupOf, CARD } from "./everyRoute";
import { legacyIndexes, legacyMigrations, legacySchema, legacyTableSchema } from "./fixtures/legacySchema";
import { bundleWorker, sproutWorker } from "./runtime";

const TOKEN = "test-migration-token";
const AT = "2026-12-20T00:00:00.000Z";
const SECRET = "s".repeat(43);
const TEST_ACCOUNT = { "X-Commons-App-Test-Account": "1" };
const logs: string[] = [];
let runtime: Miniflare;
let next = 0;
let [a, b, table] = ["", "", ""];

beforeAll(async () => {
  runtime = new Miniflare({ cf: false, unsafeInspectDurableObjects: true, handleStructuredLogs: ({ message }) => void logs.push(message), workers: [sproutWorker(await bundleWorker("tests/fixtures/legacy-worker.ts"), { MIGRATION_TOKEN: TOKEN })] });
  await runtime.ready;
}, 30_000);
afterAll(() => runtime?.dispose());
beforeEach(() => {
  [a, b, table] = ["a", "b", "c"].map((who) => `30000000-0000-4000-8000-0000000${String((next += 1)).padStart(4, "0")}${who}`);
});

/** What the copy leaves in SproutDO. The old objects are older than the four level lines, so those start empty. */
const copiedBackup = (owner: string) => ({ ...backupOf(owner, 2), level_lines: [], level_checks: [], level_events: [] });

/** See `wait` in fixtures/legacy-worker.ts. */
const slow = (id: string) => id.replace("-8000-", "-9000-");
const storage = (className: string, name: string) => runtime.unsafeGetDurableObjectStorage("sprout", className, { name });
const singleton = () => storage("SproutDO", "singleton");
type Storage = Awaited<ReturnType<typeof singleton>>;

async function insert(db: Storage, name: string, rows: object[]) {
  for (const row of rows) {
    const columns = Object.keys(row);
    await db.exec(`INSERT INTO ${name} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...Object.values(row));
  }
}

/** An old learner object as the Worker left it after `version` storage steps. */
async function oldLearner(user: string, owner: string, tableIds: string[] = [], version = legacyMigrations.length) {
  const db = await storage("SproutAppDO", `user:${user}`);
  for (const sql of [...legacySchema, ...legacyIndexes, ...legacyMigrations.slice(0, version).flatMap(({ statements }) => statements)]) await db.exec(sql);
  const names = (await db.exec("SELECT name FROM sqlite_master WHERE type = 'table'")).map((row) => String(row.name));
  for (const [name, rows] of Object.entries(backupOf(owner, 2))) {
    if (!names.includes(name)) continue;
    if (name === "card_texts") {
      await db.exec("UPDATE card_texts SET notes = ? WHERE card_id = ? AND lang = 'cantonese'", owner, CARD);
      await insert(db, name, rows.filter(({ lang }) => lang === "spanish"));
      continue;
    }
    const columns = (await db.exec(`SELECT name FROM pragma_table_info('${name}')`)).map((row) => row.name);
    await insert(db, name, rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => columns.includes(column)))));
  }
  if (names.includes("my_tables")) await insert(db, "my_tables", tableIds.map((table_id) => ({ table_id, name: "Old name", joined_at: AT })));
  return db;
}

async function oldTable(id: string, members: string[]) {
  const db = await storage("SproutTableDO", `table:${id}`);
  for (const sql of legacyTableSchema) await db.exec(sql);
  const day = new Date().toISOString().slice(0, 10);
  await insert(db, "tables", [{ id, name: "Sunday yum cha", tz: "UTC", invite_hash: createHash("sha256").update(SECRET).digest("hex"), created_by: members[0], created_at: AT }]);
  await insert(db, "table_members", members.map((user_id, i) => ({ user_id, seat: i + 1, display_name: `Guest ${i + 1}`, avatar_id: "panda", joined_at: AT })));
  await insert(db, "table_bites", [{ day, slot: 1, bite_id: "bite-1", title: "Tea" }, { day: "2026-01-01", slot: 1, bite_id: "old", title: "Old" }]);
  await insert(db, "table_completions", [{ day, slot: 1, user_id: members[0], score: 0.5, completed_at: AT }]);
  return db;
}

async function send(user: string, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const response = await runtime.dispatchFetch(`https://sprout.test${path}`, {
    method: init.method ?? "GET", headers: { "Content-Type": "application/json", "X-Commons-App-User": user, ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: response.status, headers: response.headers, body: (await response.json()) as Record<string, any> };
}
const backup = async (user: string) =>
  (await send("", "/_admin/export", { headers: { Authorization: `Bearer ${TOKEN}`, "X-Migration-User": user } })).body.tables as Record<string, unknown[]>;
const join = (user: string, id = table) =>
  send(user, "/api/sprout/tables/join", { method: "POST", body: { token: `${id}.${SECRET}`, displayName: "Joined", avatarId: "frog" } });

async function old(binding: "SPROUT" | "TABLES", name: string, path = "/asked", init?: { method: string; body: string }) {
  const objects = await runtime.getDurableObjectNamespace(binding);
  return objects.get(objects.idFromName(name)).fetch(`https://old.test${path}`, init);
}
const asked = async (binding: "SPROUT" | "TABLES", name: string) => (await old(binding, name)).json();
const isSealed = async (db: Storage) => (await db.exec("SELECT name FROM sqlite_master WHERE name = '_legacy_sealed'")).length === 1;
const copied = async (name: "migrated_users" | "migrated_tables", id: string) =>
  (await (await singleton()).exec(`SELECT * FROM ${name} WHERE ${name === "migrated_users" ? "user_id" : "table_id"} = ?`, id)).length;

const sorted = (tables: Record<string, unknown[]>) =>
  Object.fromEntries(learnerTables.map((name) => [name, tables[name].map((row) => JSON.stringify(Object.entries(row as object).sort())).sort()]));

test("the first request copies the learner and their family table, and seals the old objects", async () => {
  const [learner, family] = [await oldLearner(a, "owner-a", [table]), await oldTable(table, [a, b])];
  const before = await learner.exec("SELECT * FROM ear_cards");

  const state = await send(a, "/api/sprout/state");
  expect(state).toMatchObject({ status: 200, body: { user_id: a, stats: { total_cards: 2, total_reviews: 1, personal_corpus_count: 1 }, completed_lessons: ["lesson-1"] } });
  expect(sorted(await backup(a))).toEqual(sorted(copiedBackup("owner-a")));
  expect((await send(a, "/api/sprout/tables")).body).toEqual({ tables: [{ id: table, name: "Sunday yum cha", tz: "UTC", joinedAt: AT }] });
  expect((await send(a, `/api/sprout/tables/${table}`)).body).toMatchObject({
    createdBy: a, createdAt: AT, members: [{ userId: a, seat: 1 }, { userId: b, seat: 2 }],
    bites: [{ slot: 1, biteId: "bite-1", title: "Tea" }], completions: [{ slot: 1, userId: a, score: 0.5, completedAt: AT }],
  });
  const db = await singleton();
  expect(await db.exec("SELECT invite_hash FROM tables WHERE id = ?", table)).toEqual(await family.exec("SELECT invite_hash FROM tables"));
  expect(await db.exec("SELECT day FROM table_bites WHERE table_id = ?", table)).toHaveLength(2);
  expect([await copied("migrated_users", a), await copied("migrated_tables", table), await copied("migrated_users", b)]).toEqual([1, 1, 0]);

  // The old rows stay as they were, and nothing can change them any more.
  expect([await isSealed(learner), await isSealed(family)]).toEqual([true, true]);
  expect(await learner.exec("SELECT * FROM ear_cards")).toEqual(before);
  const seals = await learner.exec("SELECT * FROM _legacy_sealed");
  expect((await old("SPROUT", `user:${a}`, "/api/sprout/cards", { method: "POST", body: '{"english":"late"}' })).status).toBe(409);
  expect((await old("TABLES", `table:${table}`, "/leave", { method: "POST", body: JSON.stringify({ userId: a }) })).status).toBe(409);
  const read = await old("SPROUT", `user:${a}`, "/api/sprout/state");
  expect([read.status, read.headers.get("Retry-After")]).toEqual([503, "1"]);
  expect(await learner.exec("SELECT * FROM _legacy_sealed")).toEqual(seals);

  // Later requests use only the new object.
  expect([await asked("SPROUT", `user:${a}`), await asked("TABLES", `table:${table}`)]).toEqual([1, 1]);
});

test("an old invite link works before the person who made the table has come back", async () => {
  const learner = await oldLearner(a, "owner-a", [table]);
  await oldTable(table, [a]);
  const joined = await join(b);
  expect(joined).toMatchObject({ status: 200, body: { id: table, members: [{ userId: a, seat: 1 }, { userId: b, seat: 2, displayName: "Joined" }] } });
  expect([await copied("migrated_users", a), await isSealed(learner)]).toEqual([0, false]);

  // The creator's own copy comes later and must not undo the new seat.
  expect((await send(a, "/api/sprout/state")).body.stats.total_cards).toBe(2);
  expect((await send(a, `/api/sprout/tables/${table}`)).body.members).toHaveLength(2);
  expect(await asked("TABLES", `table:${table}`)).toBe(1);
  expect((await send(b, "/api/sprout/tables")).body.tables).toHaveLength(1);
});

test("a member can open a table that their own old object had forgotten", async () => {
  await oldTable(table, [a]);
  expect((await send(a, "/api/sprout/tables")).body.tables).toEqual([]);
  expect((await send(b, `/api/sprout/tables/${table}`)).status).toBe(403);
  expect((await send(a, `/api/sprout/tables/${table}`)).status).toBe(200);
  expect((await send(a, "/api/sprout/tables")).body.tables).toHaveLength(1);
});

test("first requests that arrive together share one copy, and nobody else waits for it", async () => {
  a = slow(a);
  await oldLearner(a, "owner-a", [table]);
  await oldTable(table, [a]);
  await send(b, "/api/sprout/state");
  const done: string[] = [];
  const first = Promise.all([
    ...Array.from({ length: 6 }, () => send(a, "/api/sprout/state")),
    send(a, "/api/sprout/cards", { method: "POST", body: { english: "new", canto_trad: "新" } }),
  ]).then((answers) => { done.push("a"); return answers; });
  await send(b, "/api/sprout/state").then(() => done.push("b"));
  const answers = await first;
  expect(done).toEqual(["b", "a"]);
  expect(answers.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200, 200, 201]);
  expect([await asked("SPROUT", `user:${a}`), await asked("TABLES", `table:${table}`), await copied("migrated_users", a)]).toEqual([1, 1, 1]);
  expect((await send(a, "/api/sprout/state")).body.stats.total_cards).toBe(3);
});

test("a join and the creator's first request at the same moment keep both seats", async () => {
  [a, table] = [slow(a), slow(table)];
  await oldLearner(a, "owner-a", [table]);
  await oldTable(table, [a]);
  const [state, joined, other] = await Promise.all([send(a, "/api/sprout/state"), join(b), send(a, `/api/sprout/tables/${table}`)]);
  expect([state.status, joined.status, other.status]).toEqual([200, 200, 200]);
  expect((await send(a, `/api/sprout/tables/${table}`)).body.members.map(({ userId }: { userId: string }) => userId)).toEqual([a, b]);
});

test("a reset test account starts empty and its old rows never come back", async () => {
  const learner = await oldLearner(a, "owner-a", [table]);
  await oldTable(table, [a, b]);
  await oldLearner(b, "owner-b", [table]);
  await send(b, "/api/sprout/state");
  const friend = await backup(b);
  expect((await send(a, "/api/sprout/test/reset", { method: "POST", headers: TEST_ACCOUNT })).status).toBe(200);
  await runtime.unsafeEvictDurableObject("sprout", "SproutDO", { name: "singleton" });
  expect((await send(a, "/api/sprout/state")).body.stats).toMatchObject({ total_cards: 0, total_reviews: 0 });
  expect((await send(a, "/api/sprout/tables")).body.tables).toEqual([]);
  expect((await send(b, `/api/sprout/tables/${table}`)).body.members).toMatchObject([{ userId: b, seat: 2 }]);
  expect(await backup(b)).toEqual(friend);
  expect(await learner.exec("SELECT COUNT(*) AS n FROM ear_cards")).toEqual([{ n: 2 }]);
  expect(await asked("SPROUT", `user:${a}`)).toBe(1);
});

test("a new learner and an unknown table leave nothing behind in old storage", async () => {
  expect((await send(a, "/api/sprout/state")).body.stats.total_cards).toBe(0);
  expect(await copied("migrated_users", a)).toBe(1);
  expect((await join(a)).status).toBe(403);
  expect((await send(a, `/api/sprout/tables/${table}`)).status).toBe(403);
  expect(await copied("migrated_tables", table)).toBe(0);
  for (const [className, name] of [["SproutAppDO", `user:${a}`], ["SproutTableDO", `table:${table}`]]) {
    expect(await (await storage(className, name)).exec("SELECT name FROM sqlite_master WHERE name NOT GLOB '_cf_*' AND name NOT GLOB '__miniflare_*'"), className).toEqual([]);
  }
});

test.each(legacyMigrations.map((_, version) => version))("an account last used at storage step %i is copied whole", async (version) => {
  const learner = await oldLearner(a, "owner-a", [], version);
  expect((await send(a, "/api/sprout/state")).body.stats).toMatchObject({ total_cards: 2, total_reviews: 1 });
  const [tables, expected] = [await backup(a), backupOf("owner-a", 2)];
  const names = (await learner.exec("SELECT name FROM sqlite_master WHERE type = 'table'")).map(({ name }) => name);
  for (const name of learnerTables) {
    if (name !== "card_texts") expect(tables[name].length, name).toBe(names.includes(name) ? expected[name].length : 0);
  }
  const unchanged = ["ear_cards", "user_corpus", "tutor_sessions", "course_progress", "level_profiles", "learner_prefs"];
  for (const name of unchanged) expect(sorted({ ...expected, [name]: tables[name] }), name).toEqual(sorted(expected));
  expect(tables.card_texts).toMatchObject([{ card_id: CARD, lang: "cantonese", text: "其實" }, { card_id: "card-2", lang: "mandarin", text: "謝謝" }]);
  expect(tables.review_logs).toMatchObject([{ id: "log-1", hint: 0, mode: version >= 2 ? "speak" : "flip" }]);
  expect(await isSealed(learner)).toBe(true);
});

const newCard = (user: string) => send(user, "/api/sprout/cards", { method: "POST", body: { english: "new", canto_trad: "新" } });
const reset = (user: string) => send(user, "/api/sprout/test/reset", { method: "POST", headers: TEST_ACCOUNT });
const tableIds = async (user: string) => (await send(user, "/api/sprout/tables")).body.tables.map(({ id }: { id: string }) => id);
const pending = async (user: string) => (await (await singleton()).exec("SELECT table_id FROM pending_tables WHERE user_id = ?", user)).map((row) => row.table_id);
const skips = async (user: string) =>
  (await singleton()).exec("SELECT table_name, reason FROM migration_skips WHERE user_id = ? AND recorded_at != '' ORDER BY rowid", user);

test("when a learner's old object cannot answer, nothing is half copied, the answer is a 503, and the next request tries again", async () => {
  const learner = await oldLearner(a, "owner-a");
  await old("SPROUT", `user:${a}`, "/break");
  for (const failed of [await send(a, "/api/sprout/state"), await newCard(a), await reset(a)]) {
    expect([failed.status, failed.headers.get("Retry-After")]).toEqual([503, "1"]);
  }
  expect([await copied("migrated_users", a), await isSealed(learner)]).toEqual([0, false]);
  expect(await (await singleton()).exec("SELECT * FROM ear_cards WHERE user_id = ?", a)).toEqual([]);

  await old("SPROUT", `user:${a}`, "/mend");
  expect((await newCard(a)).status).toBe(201);
  expect((await send(a, "/api/sprout/state")).body.stats.total_cards).toBe(3);
  expect(await isSealed(learner)).toBe(true);
});

test("a failure to store the rows is a 500, not a restart, and leaves nothing half copied", async () => {
  await oldLearner(a, "owner-a", [table]);
  const db = await singleton();
  await send(b, "/api/sprout/state");
  await db.exec("ALTER TABLE solo_days RENAME TO hidden");
  const failed = await send(a, "/api/sprout/state").finally(() => db.exec("ALTER TABLE hidden RENAME TO solo_days"));
  expect([failed.status, failed.headers.get("Retry-After")]).toEqual([500, null]);
  expect([await copied("migrated_users", a), await pending(a), await db.exec("SELECT * FROM ear_cards WHERE user_id = ?", a)]).toEqual([0, [], []]);
  expect((await send(a, "/api/sprout/state")).body.stats.total_cards).toBe(2);
});

test("a family table that cannot be read blocks only itself, and is copied once it answers", async () => {
  const healthy = table.replace("-8000-", "-a000-");
  await oldLearner(a, "owner-a", [table, healthy]);
  const family = await oldTable(table, [a]);
  await oldTable(healthy, [a]);
  await family.exec("ALTER TABLE table_members RENAME TO hidden");

  expect(await send(a, "/api/sprout/state")).toMatchObject({ status: 200, body: { stats: { total_cards: 2, total_reviews: 1 } } });
  expect((await send(a, "/api/sprout/cards")).body.cards).toHaveLength(2);
  expect(sorted(await backup(a))).toEqual(sorted(copiedBackup("owner-a")));
  expect((await newCard(a)).status).toBe(201);
  expect(await tableIds(a)).toEqual([healthy]);
  expect((await send(a, `/api/sprout/tables/${healthy}`)).status).toBe(200);
  for (const failed of [await send(a, `/api/sprout/tables/${table}`), await join(b)]) {
    expect([failed.status, failed.headers.get("Retry-After")]).toEqual([503, "1"]);
  }
  expect([await copied("migrated_users", a), await copied("migrated_tables", table), await isSealed(family), await pending(a)]).toEqual([1, 0, false, [table]]);

  await family.exec("ALTER TABLE hidden RENAME TO table_members");
  expect(await tableIds(a)).toEqual([table, healthy]);
  expect([await pending(a), await isSealed(family)]).toEqual([[], true]);
  expect((await send(a, "/api/sprout/state")).body.stats.total_cards).toBe(3);
});

test("opening a table that failed before also copies it", async () => {
  await oldLearner(a, "owner-a", [table]);
  const family = await oldTable(table, [a]);
  await family.exec("ALTER TABLE table_members RENAME TO hidden");
  await send(a, "/api/sprout/state");
  expect(await pending(a)).toEqual([table]);
  await family.exec("ALTER TABLE hidden RENAME TO table_members");
  expect((await send(a, `/api/sprout/tables/${table}`)).status).toBe(200);
  expect(await pending(a)).toEqual([]);
});

test("learners who share a table and arrive together copy it once", async () => {
  table = slow(table);
  await Promise.all([oldLearner(a, "owner-a", [table]), oldLearner(b, "owner-b", [table]), oldTable(table, [a, b])]);
  const states = await Promise.all([a, b].map((user) => send(user, "/api/sprout/state")));
  expect(states.map(({ status }) => status)).toEqual([200, 200]);
  expect([await tableIds(a), await tableIds(b), await asked("TABLES", `table:${table}`)]).toEqual([[table], [table], 1]);
});

test("a test account resets even when its family table cannot be read, before or after its first visit", async () => {
  const [family, learner] = [await oldTable(table, [a, b]), await oldLearner(a, "owner-a", [table])];
  await oldLearner(b, "owner-b", [table]);
  await family.exec("ALTER TABLE table_members RENAME TO hidden");
  expect((await reset(a)).body).toEqual({ reset: true });
  expect([await isSealed(learner), await asked("TABLES", `table:${table}`)]).toEqual([true, 0]);
  await send(b, "/api/sprout/state");
  expect(await pending(b)).toEqual([table]);
  expect((await reset(b)).body).toEqual({ reset: true });
  for (const user of [a, b]) {
    expect((await send(user, "/api/sprout/state")).body.stats).toMatchObject({ total_cards: 0, total_reviews: 0 });
    expect([await pending(user), await tableIds(user)]).toEqual([[], []]);
  }
});

test("a friend who opens an old table later does not seat a reset account again", async () => {
  await oldLearner(a, "owner-a", [table]);
  await oldTable(table, [a, b]);
  expect((await reset(a)).status).toBe(200);
  expect(await copied("migrated_tables", table)).toBe(0);
  const opened = (await send(b, `/api/sprout/tables/${table}`)).body;
  expect(opened.members).toMatchObject([{ userId: b, seat: 2 }]);
  expect(opened.completions).toEqual([]);
  expect(await tableIds(a)).toEqual([]);
  expect((await send(a, `/api/sprout/tables/${table}`)).status).toBe(403);
  expect(await (await singleton()).exec("SELECT * FROM table_completions WHERE user_id = ?", a)).toEqual([]);

  // The invite still works, and the old score does not count against the new one.
  expect((await join(a)).body.members).toMatchObject([{ userId: a, seat: 1, displayName: "Joined" }, { userId: b, seat: 2 }]);
  const { day } = opened;
  const done = await send(a, `/api/sprout/tables/${table}/completions`, { method: "POST", body: { day, slot: 1, score: 1 } });
  expect(done.body.completions).toMatchObject([{ userId: a, score: 1 }]);
});

test("an unknown table asks its old object only once, and is not remembered as copied", async () => {
  for (let i = 0; i < 3; i += 1) {
    expect((await send(a, `/api/sprout/tables/${table}`)).status).toBe(403);
    expect((await join(b)).status).toBe(403);
  }
  expect([await asked("TABLES", `table:${table}`), await copied("migrated_tables", table)]).toEqual([1, 0]);
});

test("old rows without a usable ID get a new one", async () => {
  const learner = await oldLearner(a, "owner-a");
  for (const rating of [1, 2]) await learner.exec("INSERT INTO review_logs (id, card_id, rating, reviewed_at) VALUES (NULL, ?, ?, ?)", CARD, rating, AT);
  await learner.exec("INSERT INTO user_corpus (id, language, text, created_at) VALUES (NULL, 'cantonese', '早晨', ?)", AT);
  await learner.exec("INSERT INTO tutor_sessions (id, lane, title, raw_notes, created_at) VALUES (x'00ff', 'cantonese', 'Blob', 'notes', ?)", AT);
  expect(await send(a, "/api/sprout/state")).toMatchObject({ status: 200, body: { stats: { total_cards: 2, total_reviews: 3, personal_corpus_count: 2 } } });

  const uuid = expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f-]{27}$/);
  const { review_logs, user_corpus, tutor_sessions } = await backup(a);
  expect(review_logs).toEqual(expect.arrayContaining([1, 2].map((rating) => expect.objectContaining({ id: uuid, card_id: CARD, rating }))));
  expect(user_corpus).toContainEqual(expect.objectContaining({ id: uuid, text: "早晨" }));
  expect(tutor_sessions).toContainEqual(expect.objectContaining({ id: uuid, title: "Blob", raw_notes: "notes" }));
  expect(await skips(a)).toEqual([]);
  const [{ id }] = (user_corpus as { id: string; text: string }[]).filter(({ text }) => text === "早晨");
  expect((await send(a, `/api/sprout/corpus/${id}`, { method: "DELETE" })).status).toBe(200);
});

test("an old row that the new tables refuse is recorded and left behind, and everything else is copied", async () => {
  const learner = await oldLearner(a, "owner-a", [table]);
  await learner.exec("INSERT INTO level_profiles (lane, updated_at) VALUES (NULL, ?)", AT);
  await learner.exec("INSERT INTO ear_cards (id, source_kind, source_id, canto_trad, english, due_at, created_at) VALUES (x'01', 'custom', '', '壞', 'bad', 0, ?)", AT);
  await learner.exec("INSERT INTO course_progress (lesson_id, course_id, completed_at) VALUES (NULL, 'course', ?)", AT);
  const family = await oldTable(table, [a, b]);
  await family.exec("INSERT INTO table_completions (day, slot, user_id, score, completed_at) VALUES ('2026-01-01', 1, x'02', 1, ?)", AT);

  expect(await send(a, "/api/sprout/state")).toMatchObject({ status: 200, body: { stats: { total_cards: 2, total_reviews: 1 }, completed_lessons: ["lesson-1"] } });
  expect(sorted(await backup(a))).toEqual(sorted(copiedBackup("owner-a")));
  expect((await send(a, `/api/sprout/tables/${table}`)).body.members).toHaveLength(2);
  expect(await skips(a)).toEqual([
    { table_name: "level_profiles", reason: "constraint" }, { table_name: "ear_cards", reason: "invalid_value" },
    { table_name: "course_progress", reason: "constraint" }, { table_name: "card_texts", reason: "invalid_value" },
    { table_name: "table_completions", reason: "invalid_value" },
  ]);
  expect(await learner.exec("SELECT COUNT(*) AS n FROM ear_cards")).toEqual([{ n: 3 }]);
});

test("a table that a learner made with the old SQL tool is counted in the log, never named", async () => {
  const learner = await oldLearner(a, "owner-a");
  await learner.exec("CREATE TABLE aunties_secret_list (name TEXT)");
  await oldLearner(b, "owner-b");
  logs.length = 0;
  for (const user of [a, b]) expect((await send(user, "/api/sprout/state")).status).toBe(200);
  await expect.poll(() => logs).toEqual([JSON.stringify({ event: "sprout_legacy_extra_tables", object: "learner", count: 1 })]);
});

test("an older Worker that still reads a family table is told to ask again", async () => {
  await oldTable(table, [a]);
  const ask = async (op: string) => {
    const { status, headers } = await old("TABLES", `table:${table}`, `/${op}`, { method: "POST", body: JSON.stringify({ userId: a }) });
    return [status, headers.get("Retry-After")];
  };
  expect(await ask("detail")).toEqual([503, "1"]);
  for (const op of ["create", "join", "invite", "bites", "complete", "leave"]) expect(await ask(op), op).toEqual([409, null]);
});

test("an import into an account that was never opened keeps its old rows", async () => {
  await oldLearner(a, "owner-a");
  const headers = { Authorization: `Bearer ${TOKEN}`, "X-Migration-User": a };
  const tables = { course_progress: [{ lesson_id: "lesson-2", course_id: "course", completed_at: AT }] };
  expect((await send("", "/_admin/import", { method: "POST", headers, body: { tables } })).status).toBe(200);
  expect((await send(a, "/api/sprout/state")).body).toMatchObject({ completed_lessons: ["lesson-1", "lesson-2"], stats: { total_cards: 2 } });
});
