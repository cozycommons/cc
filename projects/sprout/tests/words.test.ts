import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { KnownWord, SavedLine, SavedWord } from "../src/contracts/words.ts";
import { scheduleFsrs, type FsrsRating } from "../src/fsrs";
import { bundleWorker, sproutWorker } from "./runtime";

const USER = "10000000-0000-4000-8000-0000000000c1";
const NOW = 1_700_000_000_000;

describe("hinted FSRS", () => {
  const states = [
    { stability: 1, difficulty: 5, reps: 0, lapses: 0 },
    { stability: 0.25, difficulty: 9, reps: 1, lapses: 2 },
    { stability: 12, difficulty: 3, reps: 4, lapses: 0 },
  ];

  test.each([2, 3, 4] as FsrsRating[])("rating %i with a hint comes back at 0.6x and keeps reps", (rating) => {
    for (const state of states) {
      const plain = scheduleFsrs(state, rating, NOW);
      const hinted = scheduleFsrs(state, rating, NOW, { hint: true });
      expect(hinted.due_at).toBeLessThan(plain.due_at);
      expect(hinted.due_at - NOW).toBeCloseTo((plain.due_at - NOW) * 0.6, -6);
      expect(hinted.reps).toBe(state.reps);
    }
  });

  test("a hint does not soften a miss", () => {
    expect(scheduleFsrs(states[2], 1, NOW, { hint: true })).toEqual(scheduleFsrs(states[2], 1, NOW));
  });
});

describe("saved words API", () => {
  let runtime: Miniflare;

  beforeAll(async () => {
    runtime = new Miniflare({ cf: false, workers: [sproutWorker(await bundleWorker("src/worker.ts"), {})] });
    await runtime.ready;
  }, 20_000);

  afterAll(async () => {
    await runtime?.dispose();
  });

  async function call<T>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
    const response = await runtime.dispatchFetch(new URL(path, "https://sprout.test"), {
      method,
      headers: { "X-Commons-App-User": USER, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.json();
    expect(response.status, JSON.stringify(payload)).toBe(status);
    return payload as T;
  }

  const audio = { label: "sprout-watch-feed", path: "clips/market-1/line-l1.m4a" };
  const input = {
    lane: "cantonese",
    word: "埋單",
    reading: "maai4 daan1",
    english: "pay the bill",
    clip_id: "market-1",
    line_id: "l1",
    word_id: "w2",
    line_text: "唔該埋單",
    line_english: "Bill, please",
    clip_audio_ref: audio,
  };

  type List = { words: unknown[]; known: unknown[]; lines: unknown[] };
  type Review = { card: { reps: number; due_at: number }; interval_days: number };

  test("saving makes one card and one word that replay the clip's own audio", async () => {
    const saved = SavedWord.parse(await call("POST", "/api/sprout/words", input, 201));
    expect(saved.clip_audio_ref).toEqual(audio);
    const again = SavedWord.parse(await call("POST", "/api/sprout/words/save", input));
    expect(again.card_id).toBe(saved.card_id);

    const state = await call<{ ear_cards: Record<string, unknown>[] }>("GET", "/api/sprout/state");
    expect(state.ear_cards).toHaveLength(1);
    expect(state.ear_cards[0]).toMatchObject({
      id: saved.card_id,
      source_kind: "watch",
      source_id: "cantonese:埋單:maai4 daan1",
      canto_trad: "埋單",
      canto_jyutping: "maai4 daan1",
      mando_trad: "",
      english: "pay the bill",
    });
    const list = await call<List>("GET", "/api/sprout/words");
    expect(list.words.map((word) => SavedWord.parse(word).clip_audio_ref)).toEqual([audio]);

    const patched = SavedWord.parse(
      await call("PATCH", `/api/sprout/words/${saved.card_id}`, { memory_trick: "bury the slip" }),
    );
    expect(patched.memory_trick).toBe("bury the slip");
    await call("PATCH", "/api/sprout/words/nope", { memory_trick: "x" }, 404);
  });

  test("three passes make a word Known, hints do not count and a miss takes it back", async () => {
    const [word] = (await call<List>("GET", "/api/sprout/words")).words.map((row) => SavedWord.parse(row));
    const review = (rating: number, hint = false) =>
      call<Review>("POST", "/api/sprout/words/review", { card_id: word.card_id, rating, hint });
    const known = async () => (await call<List>("GET", "/api/sprout/words")).known.map((row) => KnownWord.parse(row));

    await review(3);
    await review(3);
    expect((await review(3, true)).card.reps).toBe(2);
    expect(await known()).toEqual([]);
    expect((await review(3)).card.reps).toBe(3);
    expect(await known()).toMatchObject([{ word: "埋單", source: "review" }]);

    expect((await review(1)).card.reps).toBe(0);
    expect(await known()).toEqual([]);

    await call("PUT", "/api/sprout/known-words", { lane: "cantonese", word: "埋單", reading: "maai4 daan1", known: true });
    await review(1);
    expect(await known()).toMatchObject([{ source: "tap" }]);
    await call("DELETE", "/api/sprout/words/known", { lane: "cantonese", word: "埋單", reading: "maai4 daan1" });
    expect(await known()).toEqual([]);
    await call("POST", "/api/sprout/words/review", { card_id: "nope", rating: 3 }, 404);
  });

  test("the original review route follows the same hint and Known rules", async () => {
    const saved = SavedWord.parse(
      await call("POST", "/api/sprout/words", { ...input, word: "其實", reading: "kei4 sat6", english: "actually" }, 201),
    );
    const review = (hint: boolean) =>
      call<Review>("POST", "/api/sprout/review", { card_id: saved.card_id, rating: 3, hint });
    await review(false);
    await review(false);
    expect((await review(true)).card.reps).toBe(2);
    expect((await review(false)).card.reps).toBe(3);
    const { known } = await call<List>("GET", "/api/sprout/words");
    expect(known).toMatchObject([{ word: "其實", source: "review" }]);
  });

  test("a word tapped as Known leaves the review queue until Study again", async () => {
    const ref = { lane: "cantonese", word: "順便", reading: "seon6 bin2" };
    const saved = SavedWord.parse(await call("POST", "/api/sprout/words", { ...input, ...ref, english: "while at it" }, 201));
    type State = { ear_cards: { id: string; due_at: number }[]; stats: { due_cards: number } };
    const state = () => call<State>("GET", "/api/sprout/state");
    const before = (await state()).stats.due_cards;

    await call("PUT", "/api/sprout/known-words", { ...ref, known: true });
    expect((await state()).stats.due_cards).toBe(before - 1);
    const brief = await call<{ due_cards: { id: string }[] }>("GET", "/api/sprout/brief?lane=cantonese");
    expect(brief.due_cards.map((card) => card.id)).not.toContain(saved.card_id);

    await call<Review>("POST", "/api/sprout/words/review", { card_id: saved.card_id, rating: 4 });
    await call("PUT", "/api/sprout/known-words", { ...ref, known: false });
    const after = await state();
    expect(after.stats.due_cards).toBe(before);
    expect(after.ear_cards.find((card) => card.id === saved.card_id)?.due_at).toBeLessThanOrEqual(Date.now());
  });

  test("saved sentences are kept once and can be removed", async () => {
    const line = {
      clip_id: "market-1",
      line_id: "l1",
      lane: "cantonese",
      text: "唔該埋單",
      english: "Bill, please",
      clip_audio_ref: audio,
    };
    SavedLine.parse(await call("POST", "/api/sprout/saved-lines", line));
    SavedLine.parse(await call("POST", "/api/sprout/lines/save", line));
    expect((await call<List>("GET", "/api/sprout/words")).lines).toHaveLength(1);
    expect(await call("DELETE", "/api/sprout/saved-lines/market-1/l1")).toEqual({ deleted: true });
    expect((await call<List>("GET", "/api/sprout/words")).lines).toEqual([]);
  });
});
