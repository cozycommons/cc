import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { bridges, coreGraph, coreNode, patternIdsIn, patternNotes, spokenNodeIds } from "../frontend/src/graph/core";
import { familiesOf, filterKeys, layoutGraph } from "../frontend/src/graph/layout";
import { coursesOf, mergeGraphs, recommend, syllablesOf, viewGraph } from "../frontend/src/graph/model";
import { LearningGraph } from "../src/contracts/graph";
import { toneless } from "../src/contracts/watch";
import { LEARNER, memoryDatabase } from "./database";

const NOW = Date.parse("2026-12-23T00:00:00.000Z");
const AT = "2026-12-20T00:00:00.000Z";
const fixture = LearningGraph.parse(JSON.parse(readFileSync(new URL("./fixtures/graph.json", import.meta.url), "utf8")));

const known = "word:cantonese:其實:kei4 sat6";

function database() {
  const { storage, app } = memoryDatabase(NOW);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app().fetch(
      new Request(`https://sprout.test/api/sprout${path}`, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as any };
  };
  const masteryOf = async () => {
    const { body } = await call("GET", "/graph/progress");
    return Object.fromEntries(body.nodes.map((node: { node_id: string; mastery: number }) => [node.node_id, node.mastery]));
  };
  const knows = (word: string, reading: string, source: "tap" | "review" = "tap") =>
    storage.query("INSERT INTO known_words VALUES (?, 'cantonese', ?, ?, ?, ?)", LEARNER, word, reading, source, AT);
  const card = (id: string, word: string, reading: string, { reps = 0, dueAt = NOW + 1 } = {}) => {
    storage.query(
      `INSERT INTO ear_cards (user_id, id, source_kind, source_id, english, reps, due_at, created_at)
       VALUES (?, ?, 'watch', ?, 'x', ?, ?, ?)`,
      LEARNER,
      id,
      `cantonese:${word}:${reading}`,
      reps,
      dueAt,
      AT,
    );
    storage.query("INSERT INTO saved_words (user_id, card_id, lane, word, reading, created_at) VALUES (?, ?, 'cantonese', ?, ?, ?)", LEARNER, id, word, reading, AT);
  };
  const review = (cardId: string, mode: string, hint: number) =>
    storage.query(
      "INSERT INTO review_logs (user_id, id, card_id, rating, reviewed_at, hint, mode) VALUES (?, ?, ?, 3, ?, ?, ?)",
      LEARNER,
      `${cardId}-${mode}-${hint}`,
      cardId,
      AT,
      hint,
      mode,
    );
  return { storage, call, masteryOf, knows, card, review };
}

describe("core curriculum", () => {
  test("is a valid learning graph with every glue pattern in both lanes", () => {
    expect(() => LearningGraph.parse({ version: 1, publishedAt: AT, ...coreGraph })).not.toThrow();
    for (const [lane, labels] of [
      ["cantonese", [
        "原來", "其實", "以為…原來", "本來", "好似…噉", "到好似…噉", "因為…所以", "雖然…但係", "一…就…", "差唔多", "唔怪之得", "不過", "定係", "唔准",
        "所以", "跟住", "好似", "雖然", "但係", "講真", "算啦",
      ]],
      ["mandarin", ["其實", "原來", "好像", "難怪", "結果", "還是", "所以", "然後", "雖然", "但是", "一…就…", "說真的", "算了", "因為…所以", "不過", "反正", "別"]],
    ] as const) {
      const found = coreGraph.nodes.flatMap((node) => (node.kind === "pattern" && node.lane === lane ? [node.label] : []));
      expect(found).toEqual(expect.arrayContaining([...labels]));
    }
  });

  test("gives one reading per character and pairs only same sounds with different tones", () => {
    for (const node of coreGraph.nodes) {
      if (node.kind !== "word" && node.kind !== "pattern") continue;
      const syllables = syllablesOf(node.lane, node.label, node.reading);
      expect(syllables, node.id).not.toBeNull();
      for (const { tone } of syllables!) expect(tone, node.id).toBeGreaterThan(0);
    }
    for (const node of coreGraph.nodes) {
      if (node.kind !== "tone_pair" || patternNotes.has(node.id)) continue;
      const readings = coreGraph.edges.flatMap((edge) => {
        const word = edge.from === node.id ? coreNode(edge.to) : undefined;
        return word?.kind === "word" ? [word.reading] : [];
      });
      expect(new Set(readings.map(toneless)).size, node.id).toBe(1);
      expect(new Set(readings).size, node.id).toBe(2);
    }
  });

  test("ships no course lessons; they come from the published graph", () => {
    expect(coreGraph.nodes.some((node) => node.kind === "course_lesson" || node.courseRefs)).toBe(false);
    expect(coursesOf(coreGraph, ["pattern:kei4-sat6"])).toEqual([]);
    const merged = mergeGraphs(coreGraph, fixture);
    for (const id of ["pattern:kei4-sat6", known]) {
      expect(coursesOf(merged, [id]).map((ref) => ref.lessonId), id).toEqual(["lesson-example"]);
    }
    expect(coursesOf(merged, ["word:cantonese:埋單:maai4 daan1"])).toEqual([]);
  });

  test("bridges the bill, no wonder and the two tone shifts", () => {
    expect(bridges.get("word:cantonese:埋單:maai4 daan1")).toBe("word:mandarin:結帳:jié zhàng");
    expect(bridges.get("pattern:nan2-guai4")).toBe("pattern:m4-gwaai3-zi1-dak1");
    expect(patternNotes.get("pattern:gan1-zyu6")?.how).toContain("跟著");
    for (const id of ["tone-bridge-4-to-2", "tone-bridge-5-6-to-3-4", "buy-or-sell-things"]) expect(coreNode(`tone_pair:${id}`)).toBeTruthy();
  });

  test("credits speaking only to patterns in the line", () => {
    expect(patternIdsIn("外帶，謝謝。", ["hai2-shi4"])).toEqual([]);
    expect(patternIdsIn("內用還是外帶？", ["hai2-shi4"])).toEqual(["hai2-shi4"]);
    expect(patternIdsIn("隻貓肥到好似個波噉。", ["dou3-hou2-ci5"])).toEqual(["dou3-hou2-ci5"]);
    expect(spokenNodeIds(["cantonese:其實:kei4 sat6", "cantonese:冰箱:bing1 soeng1"], ["kei4-sat6"])).toEqual([
      "pattern:kei4-sat6",
      "word:cantonese:其實:kei4 sat6",
    ]);
  });

  test("credits a pattern and a word that only the published graph has", () => {
    const published = mergeGraphs(coreGraph, {
      nodes: [
        { id: "pattern:zi3-siu2", kind: "pattern", lane: "cantonese", label: "至少", reading: "zi3 siu2", gloss: "at least", patternId: "zi3-siu2" },
        { id: "word:cantonese:冰箱:bing1 soeng1", kind: "word", lane: "cantonese", label: "冰箱", reading: "bing1 soeng1", gloss: "fridge", lexKey: "cantonese:冰箱:bing1 soeng1" },
      ],
      edges: [],
    });
    expect(patternIdsIn("至少試一啖。", ["zi3-siu2"])).toEqual([]);
    expect(patternIdsIn("至少試一啖。", ["zi3-siu2"], published)).toEqual(["zi3-siu2"]);
    expect(patternIdsIn("好食！", ["zi3-siu2"], published)).toEqual([]);
    expect(spokenNodeIds(["cantonese:冰箱:bing1 soeng1"], [], published)).toEqual(["word:cantonese:冰箱:bing1 soeng1"]);
  });

  test("bridges join a Cantonese node to a Mandarin one", () => {
    expect(bridges.size).toBeGreaterThan(20);
    for (const [from, to] of bridges) {
      const ends = [coreNode(from), coreNode(to)].map((node) => node && "lane" in node && node.lane);
      expect(ends.sort(), `${from} ${to}`).toEqual(["cantonese", "mandarin"]);
    }
  });

  test("merges with the published fixture without broken edges", () => {
    const merged = mergeGraphs(coreGraph, fixture);
    const ids = new Set(merged.nodes.map((node) => node.id));
    for (const node of fixture.nodes) expect(ids).toContain(node.id);
    expect(merged.edges).toEqual(expect.arrayContaining(fixture.edges));
    for (const lane of ["cantonese", "mandarin"] as const) {
      const view = viewGraph(merged, lane);
      for (const edge of view.edges) {
        expect(view.nodes.has(edge.from), edge.from).toBe(true);
        expect(view.nodes.has(edge.to), edge.to).toBe(true);
      }
    }
    expect(viewGraph(merged, "cantonese").nodes.has(known)).toBe(false);
  });

  test.each(["cantonese", "mandarin"] as const)("lays out %s without overlapping nodes", (lane) => {
    const view = viewGraph(mergeGraphs(coreGraph, fixture), lane);
    const focus = ["pattern:kei4-sat6", "pattern:qi2-shi2", "pattern:seoi1-jin4", "pattern:sui1-ran2"];
    for (const filter of filterKeys) {
      for (const columns of [1, 2, 4]) {
        const { at, width, height } = layoutGraph(view, familiesOf(view, filter, focus), columns);
        expect(at.size, filter).toBeGreaterThan(0);
        const points = [...at];
        for (const [index, [id, point]] of points.entries()) {
          expect(point.x > 0 && point.x < width && point.y > 0 && point.y < height, `${filter} ${id}`).toBe(true);
          for (const [other, next] of points.slice(index + 1)) {
            expect(Math.hypot(point.x - next.x, point.y - next.y), `${filter} ${columns} ${id} ${other}`).toBeGreaterThanOrEqual(50);
          }
        }
      }
    }
  });
});

describe("mastery", () => {
  test("is empty for a new learner", async () => {
    const { masteryOf } = database();
    expect(await masteryOf()).toEqual({});
  });

  test("comes from known words, saved cards and speaking reviews", async () => {
    const { masteryOf, knows, card, review } = database();
    knows("其實", "kei4 sat6");
    knows("原來", "jyun4 loi4", "review");
    card("saved", "所以", "so2 ji5");
    card("spoken", "跟住", "gan1 zyu6");
    review("spoken", "speak", 0);
    card("hinted", "好似", "hou2 ci5");
    review("hinted", "speak", 1);
    review("hinted", "flip", 0);
    card("held", "講真", "gong2 zan1", { reps: 3 });

    expect(await masteryOf()).toMatchObject({
      [known]: 1,
      "pattern:kei4-sat6": 1,
      "char:實": 1,
      "pattern:jyun4-loi4": 3,
      "char:來": 1,
      "pattern:so2-ji5": 1,
      "pattern:gan1-zyu6": 2,
      "pattern:hou2-ci5": 1,
      "pattern:gong2-zan1": 3,
    });
  });

  test("never lowers on an event, and a manual change cannot hide review history", async () => {
    const { call, masteryOf, knows } = database();
    const node_id = "pattern:syun3-laa1";
    expect((await call("POST", "/graph/node-event", { node_id, event: "spoken" })).body).toMatchObject({ mastery: 2 });
    expect((await call("POST", "/graph/node-event", { node_id, event: "exposed" })).body).toMatchObject({ mastery: 2 });
    expect((await call("PUT", "/graph/progress", { node_id, mastery: 0 })).body).toMatchObject({ node_id, mastery: 0 });
    knows("算啦", "syun3 laa1", "review");
    expect((await call("PUT", "/graph/progress", { node_id, mastery: 0 })).body).toMatchObject({ mastery: 3 });
    expect((await masteryOf())[node_id]).toBe(3);
  });

  test("refuses bad input", async () => {
    const { call } = database();
    for (const [method, path, body] of [
      ["PUT", "/graph/progress", { node_id: "pattern:x", mastery: 4 }],
      ["PUT", "/graph/progress", { node_id: "nope", mastery: 1 }],
      ["POST", "/graph/node-event", { node_id: "pattern:x", event: "forgot" }],
      ["POST", "/graph/focus", { node_ids: Array.from({ length: 13 }, (_, n) => `pattern:p${n}`) }],
      ["POST", "/graph/focus", {}],
    ] as const) {
      expect((await call(method, path, body)).status, JSON.stringify(body)).toBe(422);
    }
    expect((await call("GET", "/graph/elsewhere")).status).toBe(404);
  });
});

describe("recommendations", () => {
  const ids = (suggestions: { nodeId: string }[]) => suggestions.map((entry) => entry.nodeId);

  test("start a new learner on patterns with no prerequisites", async () => {
    const { call } = database();
    const { suggestions } = (await call("GET", "/graph/focus")).body;
    expect(suggestions.length).toBe(5);
    for (const entry of suggestions) {
      expect(coreGraph.edges.some((edge) => edge.kind === "builds_on" && edge.from === entry.nodeId)).toBe(false);
    }
    expect(suggestions[0]).toMatchObject({ nodeId: "pattern:jyun4-loi4", reason: "unlocks_most", mastery: 0 });
  });

  test("open a pattern once everything it builds on is recognized", async () => {
    const { call, knows } = database();
    knows("其實", "kei4 sat6");
    knows("所以", "so2 ji5");
    const first = (await call("GET", "/graph/focus")).body.suggestions;
    expect(ids(first).slice(0, 2).sort()).toEqual(["pattern:bun2-loi4", "pattern:gong2-zan1"]);
    expect(first[0].headline).toContain("You know 其實");
    expect(ids(first)).not.toContain("pattern:seoi1-jin4");

    knows("但係", "daan6 hai6");
    expect(ids((await call("GET", "/graph/focus")).body.suggestions)).toContain("pattern:seoi1-jin4");
  });

  test("put due reviews first, then what you can already say", async () => {
    const { call, card } = database();
    card("due", "好似", "hou2 ci5", { dueAt: NOW - 1 });
    await call("POST", "/graph/node-event", { node_id: "pattern:syun3-laa1", event: "spoken" });
    const { body } = await call("GET", "/graph/progress");
    expect(body.due_node_ids).toContain("word:cantonese:好似:hou2 ci5");
    expect(body.suggestions.slice(0, 2)).toMatchObject([
      { nodeId: "pattern:hou2-ci5", reason: "due_review" },
      { nodeId: "pattern:syun3-laa1", reason: "almost_mastered" },
    ]);
  });

  test("follow the learner's lane and carry clips and lessons", async () => {
    const { call } = database();
    const mandarin = (await call("GET", "/graph/focus?lane=mandarin")).body.suggestions;
    for (const entry of mandarin) expect(coreNode(entry.nodeId)).toMatchObject({ lane: "mandarin" });

    const merged = recommend(mergeGraphs(coreGraph, fixture), {
      lane: "cantonese",
      mastery: () => 0,
      focus: [known],
      due: new Set(),
    });
    expect(merged[0]).toMatchObject({
      nodeId: "pattern:kei4-sat6",
      reason: "pinned",
      clipIds: ["egg-waffle-stand"],
      courseRefs: [{ lessonId: "lesson-example" }],
    });
  });
});

test("adding a phrase pack again brings its cards up to date and keeps their reviews", async () => {
  const { storage, call } = database();
  const [pack] = (await call("GET", "/phrase-packs")).body.packs;
  await call("POST", "/phrase-packs/import", { pack_id: pack.id });
  const cards = () => storage.query("SELECT mando_pinyin, english, reps FROM ear_cards WHERE user_id = ? ORDER BY source_id", LEARNER);
  storage.query("UPDATE ear_cards SET reps = 4 WHERE user_id = ?", LEARNER);
  const fresh = cards();
  storage.query("UPDATE ear_cards SET mando_pinyin = 'old', english = 'old' WHERE user_id = ?", LEARNER);
  await call("POST", "/phrase-packs/import", { pack_id: pack.id });
  expect(cards()).toEqual(fresh);
});

describe("focus", () => {
  test("toggles, sets and persists in the learner's preferences", async () => {
    const { call } = database();
    const node_id = "pattern:kei4-sat6";
    const on = (await call("POST", "/graph/focus", { node_id })).body;
    expect(on.focus_node_ids).toEqual([node_id]);
    expect(on.suggestions[0]).toMatchObject({ nodeId: node_id, reason: "pinned" });
    expect((await call("GET", "/user-prefs")).body.focus_node_ids).toEqual([node_id]);
    expect((await call("POST", "/graph/focus", { node_id, focused: true })).body.focus_node_ids).toEqual([node_id]);
    expect((await call("POST", "/graph/focus", { node_id })).body.focus_node_ids).toEqual([]);
    expect((await call("POST", "/graph/focus", { node_ids: ["char:實", "char:實", node_id] })).body.focus_node_ids).toEqual([
      "char:實",
      node_id,
    ]);
    expect((await call("GET", "/graph/progress")).body.focus_node_ids).toEqual(["char:實", node_id]);
  });

  test("a pinned word whose reading was corrected stays pinned, keeps its progress and can be unpinned", async () => {
    const { storage, call, masteryOf } = database();
    const [before, after] = ["word:mandarin:差不多:chà bù duō", "word:mandarin:差不多:chà bu duō"];
    storage.query("INSERT INTO graph_progress (user_id, node_id, mastery, updated_at) VALUES (?, ?, 2, ?)", LEARNER, before, AT);
    await call("POST", "/graph/focus", { node_id: "pattern:kei4-sat6" });
    storage.query("UPDATE user_prefs SET focus_node_ids = ? WHERE user_id = ?", JSON.stringify([before]), LEARNER);
    expect((await call("GET", "/user-prefs")).body.focus_node_ids).toEqual([after]);
    expect((await masteryOf())[after]).toBe(2);
    expect((await call("POST", "/graph/focus", { node_id: after })).body.focus_node_ids).toEqual([]);
    expect((await call("PUT", "/graph/progress", { node_id: after, mastery: 0 })).body.mastery).toBe(0);
  });

  test("names a pinned word it has no curriculum entry for", async () => {
    const { call } = database();
    const { body } = await call("POST", "/graph/focus", { node_id: "word:cantonese:香港:hoeng1 gong2" });
    expect(body.suggestions[0].headline).toBe("香港 is in your focus");
  });

  test("holds twelve and says so", async () => {
    const { call } = database();
    const full = Array.from({ length: 12 }, (_, n) => `pattern:p${n}`);
    await call("POST", "/graph/focus", { node_ids: full });
    expect((await call("POST", "/graph/focus", { node_id: "pattern:one-more" })).status).toBe(409);
    expect((await call("POST", "/graph/focus", { node_id: "pattern:p0" })).body.focus_node_ids).toHaveLength(11);
  });
});
