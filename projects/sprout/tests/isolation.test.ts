import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { learnerTables } from "../src/storage";
import { backupOf, readRoutes, writeRoutes } from "./everyRoute";
import { bundleWorker, sproutWorker } from "./runtime";

const TOKEN = "test-migration-token";
const { packs } = JSON.parse(readFileSync(new URL("../src/data/phrase-packs.json", import.meta.url), "utf8")) as { packs: { id: string }[] };
const seatTables = ["tables", "table_members", "table_bites", "table_completions"];
let runtime: Miniflare;
let next = 0;
let [a, b, tester] = ["", "", ""];

beforeAll(async () => {
  runtime = new Miniflare({ cf: false, unsafeInspectDurableObjects: true, workers: [sproutWorker(await bundleWorker("src/worker.ts"), { MIGRATION_TOKEN: TOKEN })] });
  await runtime.ready;
}, 30_000);
afterAll(() => runtime?.dispose());

async function send(user: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await runtime.dispatchFetch(`https://sprout.test${path}`, {
    method, headers: { "Content-Type": "application/json", "X-Commons-App-User": user, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body).replace("PACK", packs[0].id),
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Record<string, any> };
}
const admin = (user: string, method: string, path: string, body?: unknown) =>
  send("", method, path, body, { Authorization: `Bearer ${TOKEN}`, "X-Migration-User": user });
const load = async (user: string, tables: object) => expect((await admin(user, "POST", "/_admin/import", { tables })).status).toBe(200);

/** The stored rows themselves, so a change that no route shows still fails. */
async function rowsOf(user: string) {
  const db = await runtime.unsafeGetDurableObjectStorage("sprout", "SproutDO", { name: "singleton" });
  const rows: Record<string, unknown[]> = {};
  for (const table of [...learnerTables, "table_members", "table_completions", "migrated_users"]) {
    rows[table] = await db.exec(`SELECT * FROM ${table} WHERE user_id = ? ORDER BY rowid`.replace(table === "card_texts" ? "rowid" : "\0", "card_id, lang"), user);
  }
  return rows;
}
async function seatsAt(id: string) {
  const db = await runtime.unsafeGetDurableObjectStorage("sprout", "SproutDO", { name: "singleton" });
  return Promise.all(seatTables.map((table) => db.exec(`SELECT * FROM ${table} WHERE ${table === "tables" ? "id" : "table_id"} = ?`, id)));
}

beforeEach(async () => {
  [a, b, tester] = ["a", "b", "c"].map((who) => `10000000-0000-4000-8000-0000000${String((next += 1)).padStart(4, "0")}${who}`);
  await Promise.all([load(a, backupOf("owner-a", 1)), load(b, backupOf("owner-b", 2)), load(tester, backupOf("owner-c", 3))]);
});

const seat = (displayName: string) => ({ displayName, avatarId: "panda" });
async function makeTable(user: string, name: string) {
  const { id, day } = (await send(user, "POST", "/api/sprout/tables", { name, tz: "UTC", ...seat(name) })).body;
  const { token } = (await send(user, "POST", `/api/sprout/tables/${id}/invite`)).body;
  expect((await send(user, "POST", `/api/sprout/tables/${id}/bites`, { day, bites: [{ slot: 1, biteId: "bite-1", title: name }] })).status).toBe(200);
  expect((await send(user, "POST", `/api/sprout/tables/${id}/completions`, { day, slot: 1, score: 1 })).status).toBe(200);
  return { id, day, token } as { id: string; day: string; token: string };
}

test("two learners with the same IDs everywhere can use every route without seeing or changing each other's rows", async () => {
  for (const [me, other, mine, theirs] of [[a, b, "owner-a", "owner-b"], [b, a, "owner-b", "owner-a"]]) {
    const before = await rowsOf(other);
    for (const table of learnerTables) expect(before[table].length, table).toBeGreaterThan(0);
    expect((await send(me, "GET", "/api/sprout/state")).text).toContain(mine);
    for (const [method, path, body] of [...readRoutes, ...writeRoutes, ...readRoutes]) {
      const { status, text } = await send(me, method, path, body);
      expect(status, `${method} ${path}`).toBeLessThan(300);
      expect(text, `${method} ${path}`).not.toContain(theirs);
      expect(text, `${method} ${path}`).not.toContain("user_id\":\"" + other);
    }
    expect(await rowsOf(other)).toEqual(before);
    await load(me, backupOf(mine, me === a ? 1 : 2));
  }
});

test("answers never carry the storage key", async () => {
  for (const [method, path] of readRoutes) {
    const { body } = await send(a, method, path);
    if (/\/(?:state|health)/.test(path)) expect(body.user_id).toBe(a);
    const { user_id: _own, ...rest } = body;
    expect(JSON.stringify(rest), path).not.toContain("user_id");
  }
});

test("a family table is shared by its members and closed to everyone else", async () => {
  const [mine, theirs, shared] = [await makeTable(a, "Only A"), await makeTable(b, "Only B"), await makeTable(a, "Shared")];
  expect((await send(b, "POST", "/api/sprout/tables/join", { token: shared.token, ...seat("B") })).status).toBe(200);
  const names = async (user: string) => (await send(user, "GET", "/api/sprout/tables")).body.tables.map(({ name }: { name: string }) => name);
  expect(await names(a)).toEqual(["Only A", "Shared"]);
  expect(await names(b)).toEqual(["Only B", "Shared"]);
  expect((await send(b, "GET", `/api/sprout/tables/${shared.id}`)).text).not.toContain("invite_hash");

  const before = await Promise.all([seatsAt(theirs.id), seatsAt(shared.id)]);
  const { id, day } = theirs;
  for (const [method, path, body] of [
    ["GET", ""], ["POST", "/invite"], ["DELETE", "/membership"],
    ["POST", "/bites", { day, bites: [{ slot: 2, biteId: "x", title: "x" }] }], ["POST", "/completions", { day, slot: 1, score: 0 }],
  ] as const) expect((await send(a, method, `/api/sprout/tables/${id}${path}`, body)).status, `${method} ${path}`).toBe(403);
  const [, secret] = mine.token.split(".");
  expect((await send(a, "POST", "/api/sprout/tables/join", { token: `${id}.${secret}`, ...seat("A") })).status).toBe(403);
  expect((await send(a, "DELETE", `/api/sprout/tables/${mine.id}/membership`)).status).toBe(200);
  expect(await Promise.all([seatsAt(theirs.id), seatsAt(shared.id)])).toEqual(before);
});

test("a test account's reset empties only that account and leaves the rest of its table seated", async () => {
  const shared = await makeTable(a, "Shared");
  for (const user of [b, tester]) expect((await send(user, "POST", "/api/sprout/tables/join", { token: shared.token, ...seat(user.slice(-1)) })).status).toBe(200);
  const before = await Promise.all([rowsOf(a), rowsOf(b)]);
  const [{ migrated_at }] = (await rowsOf(tester)).migrated_users as { migrated_at: string }[];
  expect(await send(tester, "POST", "/api/sprout/test/reset", undefined, { "X-Commons-App-Test-Account": "1" })).toMatchObject({ status: 200, body: { reset: true } });

  expect(await Promise.all([rowsOf(a), rowsOf(b)])).toEqual(before);
  const after = await rowsOf(tester);
  for (const table of [...learnerTables, "table_members", "table_completions"]) expect(after[table], table).toEqual([]);
  expect(after.migrated_users).toEqual([{ user_id: tester, migrated_at, reset_at: expect.stringMatching(/^2/) }]);
  const { members } = (await send(a, "GET", `/api/sprout/tables/${shared.id}`)).body;
  expect(members.map(({ userId }: { userId: string }) => userId)).toEqual([a, b]);
});

test("a reset account that joins again the same day gets its new score, and its friend keeps theirs", async () => {
  const { id, day, token } = await makeTable(a, "Shared");
  const join = () => send(tester, "POST", "/api/sprout/tables/join", { token, ...seat("T") });
  const finish = async (score: number) => (await send(tester, "POST", `/api/sprout/tables/${id}/completions`, { day, slot: 1, score })).body.completions;
  await join();
  expect(await finish(0.5)).toMatchObject([{ userId: a, score: 1 }, { userId: tester, score: 0.5 }]);
  expect((await send(tester, "POST", "/api/sprout/test/reset", undefined, { "X-Commons-App-Test-Account": "1" })).status).toBe(200);
  await join();
  expect(await finish(1)).toMatchObject([{ userId: a, score: 1 }, { userId: tester, score: 1 }]);
});

test("counts and changes stay with their own learner when every ID is the same", async () => {
  const extra = (id: string) => ({ ...backupOf("owner-a", 1).ear_cards[1], id, source_id: id });
  await load(a, { ear_cards: [extra("card-3"), extra("card-4")] });
  const stats = async (user: string) => (await send(user, "GET", "/api/sprout/state")).body.stats;
  const due = async (user: string) => (await send(user, "GET", "/api/sprout/brief")).body.due_cards.map(({ id }: { id: string }) => id).sort();
  const same = { mastered_cards: 1, total_reviews: 1, personal_corpus_count: 1, completed_lessons: 1 };
  expect(await stats(a)).toMatchObject({ ...same, total_cards: 4, due_cards: 4 });
  expect(await stats(b)).toMatchObject({ ...same, total_cards: 2, due_cards: 2 });

  // A knows the word of a card that both have, so it stops being due only for A.
  const { lane, word, reading } = backupOf("owner-a", 1).saved_words[0];
  expect((await send(a, "PUT", "/api/sprout/known-words", { lane, word, reading, known: true })).status).toBe(200);
  expect([await due(a), await due(b)]).toEqual([["card-2", "card-3", "card-4"], ["card-1", "card-2"]]);
  expect([(await stats(a)).due_cards, (await stats(b)).due_cards]).toEqual([3, 2]);

  // B reviews, rewrites and deletes under IDs that A has too.
  expect((await send(b, "POST", "/api/sprout/review", { card_id: "card-2", rating: 3 })).body.card).toMatchObject({ reps: 1, english: "owner-b" });
  expect((await send(b, "PATCH", "/api/sprout/words/card-1", { memory_trick: "B's trick" })).status).toBe(200);
  expect((await send(b, "DELETE", "/api/sprout/corpus/corpus-1")).status).toBe(200);
  expect((await send(b, "POST", "/api/sprout/course-progress", { lesson_id: "lesson-1", course_id: "c", completed: false })).status).toBe(200);
  expect(await stats(b)).toMatchObject({ total_cards: 2, due_cards: 1, total_reviews: 2, personal_corpus_count: 0, completed_lessons: 0 });
  expect((await send(b, "DELETE", "/api/sprout/cards/card-1")).status).toBe(200);
  expect(await stats(b)).toMatchObject({ total_cards: 1, due_cards: 0, mastered_cards: 0, total_reviews: 1 });
  expect((await send(b, "GET", "/api/sprout/words")).body.words).toEqual([]);

  expect(await stats(a)).toMatchObject({ ...same, total_cards: 4, due_cards: 3 });
  expect((await send(a, "GET", "/api/sprout/words")).body.words).toMatchObject([{ card_id: "card-1", memory_trick: "owner-a" }]);
  const cards = (await send(a, "GET", "/api/sprout/cards")).body.cards as { id: string; reps: number }[];
  expect(cards.map(({ id, reps }) => [id, reps])).toEqual([["card-1", 2], ["card-2", 0], ["card-3", 0], ["card-4", 0]]);
});

test("one learner's backup imported into another account changes only that account", async () => {
  const { tables } = (await admin(a, "GET", "/_admin/export")).body;
  const claimed = Object.fromEntries(Object.entries(tables as Record<string, object[]>).map(([table, rows]) => [table, rows.map((row) => ({ ...row, user_id: tester }))]));
  const before = await Promise.all([rowsOf(a), rowsOf(tester)]);
  await load(b, claimed);
  expect(await Promise.all([rowsOf(a), rowsOf(tester)])).toEqual(before);
  expect((await admin(b, "GET", "/_admin/export")).body).toEqual({ version: 1, tables });
});

test("the object itself refuses a missing or bad identity, a wrong token and any other name", async () => {
  const objects = await runtime.getDurableObjectNamespace("APP");
  const ask = async (name: string, path: string, headers: Record<string, string> = {}) =>
    (await objects.get(objects.idFromName(name)).fetch(`https://sprout.test${path}`, { headers })).status;
  const state = "/api/sprout/state";
  expect(await ask("singleton", state)).toBe(401);
  for (const bad of ["", "nobody", `${a}0`]) expect(await ask("singleton", state, { "X-Commons-App-User": bad })).toBe(401);
  expect(await ask("singleton", state, { "X-Commons-App-User": a.toUpperCase() })).toBe(200);
  expect(await ask(`user:${a}`, state, { "X-Commons-App-User": a })).toBe(404);
  expect(await ask("singleton", "/_admin/export", { "X-Commons-App-User": a, "X-Migration-User": a })).toBe(404);
  const auth = { Authorization: `Bearer ${TOKEN}` };
  expect(await ask("singleton", "/_admin/export", { ...auth, "X-Commons-App-User": a })).toBe(400);
  expect(await ask("singleton", "/_admin/export", { ...auth, "X-Migration-User": a })).toBe(200);
});
