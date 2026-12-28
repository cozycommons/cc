import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { sproutMigrations } from "../src/migrations";
import { learnerColumns, learnerTables } from "../src/storage";
import { LEARNER, memoryDatabase, NEIGHBOR, scopeProblem, TOKEN } from "./database";
import { backupOf, readRoutes, writeRoutes } from "./everyRoute";

const NOW = Date.parse("2026-12-23T00:00:00.000Z");
const { packs } = JSON.parse(readFileSync(new URL("../src/data/phrase-packs.json", import.meta.url), "utf8")) as { packs: { id: string }[] };

test("the guard catches a query without its learner, a half-scoped join and an unbound learner", () => {
  const bad: [string, string[]][] = [
    ["SELECT * FROM ear_cards WHERE id = ?", ["card"]],
    ["DELETE FROM known_words", []],
    ["UPDATE saved_words SET memory_trick = ? WHERE card_id = ?", ["x", "card"]],
    ["INSERT INTO solo_days (lane, day, bites) VALUES (?, ?, ?)", ["a", "b", "c"]],
    ["SELECT 1 FROM ear_cards JOIN review_logs ON card_id = ear_cards.id WHERE ear_cards.user_id = ?", [LEARNER]],
    ["SELECT * FROM ear_cards WHERE user_id = ?", [NEIGHBOR]],
    ["SELECT * FROM ear_cards WHERE user_id != ''", []],
    ["SELECT * FROM table_members ORDER BY seat", []],
  ];
  for (const [sql, bindings] of bad) expect(scopeProblem(sql, bindings, LEARNER), sql).not.toBeNull();
  expect(scopeProblem("SELECT * FROM ear_cards WHERE user_id = ?", [LEARNER], LEARNER)).toBeNull();
});

test("every learner table starts its key and each index with user_id", () => {
  const { storage } = memoryDatabase(NOW);
  for (const table of learnerTables) {
    const columns = storage.query<{ name: string; pk: number }>(`SELECT name, pk FROM pragma_table_info('${table}')`);
    expect(columns.find(({ pk }) => pk === 1)?.name, table).toBe("user_id");
    expect(columns.map(({ name }) => name).sort(), table).toEqual(["user_id", ...learnerColumns[table]].sort());
    for (const { name } of storage.query<{ name: string }>(`SELECT name FROM pragma_index_list('${table}')`)) {
      expect(storage.query(`SELECT name FROM pragma_index_info('${name}') WHERE seqno = 0`), name).toEqual([{ name: "user_id" }]);
    }
  }
  for (const table of ["pending_tables", "migration_skips", "table_completions"]) {
    expect(storage.query<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE user_id = ?`, LEARNER)[0].detail, table).toMatch(/^SEARCH/);
  }
  const triggers = sproutMigrations.flatMap(({ statements }) => statements.filter((sql) => sql.startsWith("CREATE TRIGGER")));
  expect(triggers).toHaveLength(6);
  for (const sql of triggers) expect(sql).toMatch(/(?:NEW|OLD)\.user_id/);
});

test("each card trigger, in both directions, changes only the rows of the learner who wrote", () => {
  const { storage } = memoryDatabase(NOW);
  const rows = (table: string, userId: string) => storage.query(`SELECT * FROM ${table} WHERE user_id = ? ORDER BY 1, 2, 3`, userId);
  const both = (userId: string) => [rows("ear_cards", userId), rows("card_texts", userId)];
  const card = (userId: string) => storage.query("SELECT canto_trad, canto_jyutping, mando_trad, mando_pinyin FROM ear_cards WHERE user_id = ? AND id = 'card'", userId)[0];
  const texts = (userId: string) => storage.query("SELECT lang, text, reading FROM card_texts WHERE user_id = ? AND card_id = 'card' ORDER BY lang", userId);
  const columns = "(user_id, id, source_kind, source_id, canto_trad, canto_jyutping, english, due_at, created_at)";
  const add = (userId: string) =>
    storage.query(`INSERT INTO ear_cards ${columns} VALUES (?, 'card', 'custom', 's', '甲', 'gaap3', 'x', 0, '')`, userId);
  const cantonese = (text: string, reading: string) => ({ lang: "cantonese", text, reading });
  const mandarin = { lang: "mandarin", text: "乙", reading: "yǐ" };
  const steps: [sql: string, card: string[], texts: object[]][] = [
    ["UPDATE ear_cards SET canto_trad = '丙', canto_jyutping = 'bing2' WHERE user_id = ? AND id = 'card'", ["丙", "bing2", "", ""], [cantonese("丙", "bing2")]],
    ["INSERT INTO card_texts (user_id, card_id, lang, text, reading) VALUES (?, 'card', 'mandarin', '乙', 'yǐ')", ["丙", "bing2", "乙", "yǐ"], [cantonese("丙", "bing2"), mandarin]],
    ["UPDATE card_texts SET text = '丁', reading = 'ding1' WHERE user_id = ? AND card_id = 'card' AND lang = 'cantonese'", ["丁", "ding1", "乙", "yǐ"], [cantonese("丁", "ding1"), mandarin]],
    ["DELETE FROM card_texts WHERE user_id = ? AND card_id = 'card' AND lang = 'cantonese'", ["", "", "乙", "yǐ"], [mandarin]],
    ["UPDATE ear_cards SET mando_trad = '' WHERE user_id = ? AND id = 'card'", ["", "", "", "yǐ"], []],
  ];
  add(LEARNER);
  expect(both(NEIGHBOR)).toEqual([[], []]);
  add(NEIGHBOR);
  for (const [me, other] of [[LEARNER, NEIGHBOR], [NEIGHBOR, LEARNER]]) {
    const before = both(other);
    expect(texts(me)).toEqual([cantonese("甲", "gaap3")]);
    for (const [sql, stored, copied] of steps) {
      storage.query(sql, me);
      expect(Object.values(card(me)), sql).toEqual(stored);
      expect(texts(me), sql).toEqual(copied);
      expect(both(other), sql).toEqual(before);
    }
    storage.query("INSERT INTO card_texts (user_id, card_id, lang, text) VALUES (?, 'card', 'spanish', 'hola')", me);
    storage.query("DELETE FROM ear_cards WHERE user_id = ? AND id = 'card'", me);
    expect(both(me)).toEqual([[], []]);
    expect(both(other)).toEqual(before);
    add(me);
  }
});

test("every query of every route names its learner and reads no one else's rows", async () => {
  const { app, storage, queries } = memoryDatabase(NOW);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const init = { method, headers: { Authorization: `Bearer ${TOKEN}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body).replace("PACK", packs[0].id) };
    const response = await app().fetch(new Request(`https://sprout.test${path}`, init));
    expect(response.status, `${method} ${path}`).toBeLessThan(300);
    return (await response.json()) as Record<string, string>;
  };
  await call("POST", "/_admin/import", { tables: backupOf("owner", 1) });
  for (const [method, path, body] of [...readRoutes, ...writeRoutes, ...readRoutes]) await call(method, path, body);

  const seat = { displayName: "Me", avatarId: "frog" };
  const { id, day } = await call("POST", "/api/sprout/tables", { name: "Home", tz: "UTC", ...seat });
  const { token } = await call("POST", `/api/sprout/tables/${id}/invite`);
  await call("POST", "/api/sprout/tables/join", { token, ...seat });
  await call("POST", `/api/sprout/tables/${id}/bites`, { day, bites: [{ slot: 1, biteId: "a", title: "A" }] });
  await call("POST", `/api/sprout/tables/${id}/completions`, { day, slot: 1, score: 1 });
  await call("GET", `/api/sprout/tables/${id}`);
  await call("GET", "/api/sprout/tables");
  await call("DELETE", `/api/sprout/tables/${id}/membership`);
  await call("GET", "/_admin/export");
  await call("POST", "/api/sprout/test/reset", undefined, { "X-Commons-App-Test-Account": "1" });

  const seen = [...queries].join("\n");
  for (const table of learnerTables) for (const verb of ["FROM", "INTO"]) expect(seen, `${verb} ${table}`).toMatch(new RegExp(`${verb} ${table}\\b`));
  for (const table of learnerTables) expect(storage.query(`SELECT * FROM ${table}`), table).toEqual([]);
});
