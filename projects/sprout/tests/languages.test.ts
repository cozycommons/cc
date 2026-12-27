import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { feedPool, proposeDishes, stepsFor } from "../frontend/src/table/bites";
import { openPool } from "../frontend/src/table/openBites";
import { problems } from "../scripts/contracts";
import { proofread } from "../scripts/proofread-curriculum";
import { SpeechTarget } from "../src/contracts/speech";
import { BiteItem, Lane, readingProblem } from "../src/contracts/watch";
import {
  cardTexts, DEFAULT_LANGUAGE, getLanguage, hasStarterContent, isScored, isSupportedLanguage, languageFromTag, languageIds, listLanguages,
  scoredLanguages, starterLanguages, toneOfReading, usesScript, type LanguageId,
} from "../src/languages";
import { CardCreateInput, CorpusItemInput, PrefsPatch } from "../src/schemas";

describe("language registry", () => {
  test("keeps the two languages that shipped, in order, and has at least one more", () => {
    expect(starterLanguages).toEqual(["cantonese", "mandarin"]);
    expect(scoredLanguages).toEqual(["cantonese", "mandarin"]);
    expect(DEFAULT_LANGUAGE).toBe("cantonese");
    expect(languageIds.length).toBeGreaterThan(2);
    expect(getLanguage("cantonese")).toMatchObject({ bcp47: "zh-HK", readingSystem: "jyutping", tones: 6, regionalLabel: "Hong Kong Cantonese" });
    expect(getLanguage("mandarin")).toMatchObject({ bcp47: "zh-TW", readingSystem: "pinyin", tones: 5, regionalLabel: "Taiwan Mandarin" });
  });

  test("every entry is usable: its own ID, a real tag, a working voice pattern and scoring only with tones", () => {
    for (const entry of listLanguages()) {
      expect(getLanguage(entry.id as LanguageId)).toBe(entry);
      expect(entry.id).toMatch(/^[a-z]+$/);
      expect(new Intl.Locale(entry.bcp47).toString()).toBe(entry.bcp47);
      expect(languageFromTag(entry.bcp47)).toBe(entry.id);
      expect(entry.bcp47).toMatch(new RegExp(entry.ttsVoiceHint, "i"));
      if (entry.scored) expect(entry.tones).toBeGreaterThan(0);
    }
  });

  test.each(["klingon", "", "Cantonese", "cantonese ", "constructor", "__proto__", "toString", null, undefined, 3, ["spanish"]])("rejects %j", (id) => {
    expect(isSupportedLanguage(id)).toBe(false);
    expect(Lane.safeParse(id).success).toBe(false);
  });

  test.each([
    ["yue", "cantonese"], ["yue-Hant-HK", "cantonese"], ["zh-HK", "cantonese"], ["zh-Hant-HK", "cantonese"], ["Cantonese", "cantonese"],
    ["cmn", "mandarin"], ["zh", "mandarin"], ["zh-Hant-TW", "mandarin"], ["zh_CN", "mandarin"], ["es", "spanish"], ["es-419", "spanish"],
    ["ja", null], ["est", null], ["", null], ["-", null],
  ])("reads the tag %s as %s", (tag, id) => expect(languageFromTag(tag)).toBe(id));

  test("answers per-language questions without naming a language", () => {
    expect([toneOfReading("cantonese", "kei4"), toneOfReading("mandarin", "qí"), toneOfReading("mandarin", "de"), toneOfReading("spanish", "café")]).toEqual([4, 2, 5, 0]);
    expect([usesScript("spanish", "¿Qué?"), usesScript("spanish", "你好"), usesScript("mandarin", "你好"), usesScript("cantonese", "hello")]).toEqual([true, false, true, false]);
    expect([hasStarterContent("spanish"), isScored("spanish")]).toEqual([false, false]);
    expect(readingProblem("spanish", "ho", 1)).toContain("no tones");
    const card = { canto_trad: "你好", canto_jyutping: "nei5 hou2", mando_trad: "", mando_pinyin: "", texts: { spanish: { text: "hola", reading: "" } } };
    expect(cardTexts(card)).toEqual([{ lane: "cantonese", text: "你好", reading: "nei5 hou2" }, { lane: "spanish", text: "hola", reading: "" }]);
  });
});

test("inputs reject unknown languages, a card holds the longest corpus entry, and the app opens only in a language it has content for", () => {
  const card = (texts: unknown) => CardCreateInput.safeParse({ english: "hello", texts }).success;
  expect(card({ spanish: { text: "hola" } })).toBe(true);
  for (const bad of [{ klingon: { text: "nuqneH" } }, { spanish: { text: "" } }, { spanish: "hola" }, { spanish: { text: "hola", tone: 1 } }]) expect(card(bad)).toBe(false);
  const { text, notes } = CorpusItemInput.parse({ text: "好".repeat(300), notes: "n".repeat(500) });
  expect(CardCreateInput.safeParse({ english: "x", canto_trad: text, mando_trad: text, texts: { spanish: { text } }, bridge_note: notes }).success).toBe(true);
  expect(["cantonese", "mandarin", "spanish"].map((primary_lane) => PrefsPatch.safeParse({ primary_lane }).success)).toEqual([true, true, false]);
  expect(SpeechTarget.shape.lane.safeParse("spanish").success).toBe(false);
});

const spanish = JSON.parse(readFileSync("tests/fixtures/curriculum-spanish.json", "utf8")) as Record<string, unknown>;

describe("a third language", () => {
  test("has a curriculum that passes the contract and the proofreader", () => {
    expect(problems("curriculum", spanish)).toEqual([]);
    const { lines, findings } = proofread([{ name: "cafe", data: spanish }]);
    expect(lines).toBe(5);
    expect(findings.filter(({ severity }) => severity === "error")).toEqual([]);
  });

  test("is proofread for its script and for one phrase with two meanings, never for syllables", () => {
    const line = (text: string, english: string) => ({ language: "es", text, english });
    const rules = (...data: unknown[]) => proofread([{ name: "pack", data }]).findings.map(({ rule }) => rule);
    expect(rules(line("我要咖啡", "I want coffee"))).toEqual(["script"]);
    expect(rules(line("¡Hasta luego!", "Goodbye"), line("Hasta luego", "See you later"))).toEqual(["gloss-conflict"]);
    expect(rules(line("Buenos días", "Good morning"), { language: "es", title: "Saludos" })).toEqual([]);
  });

  const phrase = (id: string, text: string, english: string) => ({ id, text, english, syllables: [], audio: null, f0: null });
  const bite = (id: string, kind: "cultural" | "speak", lane = "spanish"): unknown => ({
    id, lane, kind, packId: "cafe", title: id, intro: "", band: 1, kidSafe: true, estSeconds: 60, patternTags: [],
    phrases: [phrase("p1", "¿Qué le sirvo?", "What can I get you?"), phrase("p2", "Un café, por favor.", "A coffee, please.")],
    ...(kind === "speak" ? { turns: [{ role: "partner", phraseId: "p1" }, { role: "learner", phraseId: "p2" }] } : {}),
  });

  test("has bites the picker offers, longest unseen first, without the other languages' starter bites", () => {
    const feed = feedPool([bite("menu", "cultural"), bite("tapas", "cultural"), bite("order", "speak"), bite("pay", "speak")].map((raw) => BiteItem.parse(raw)));
    const diner = { feed, open: openPool, lane: "spanish" as const, kids: false, day: "2026-12-27", seed: "a" };
    const first = proposeDishes(diner);
    expect(first.map(({ slot }) => slot)).toEqual([1, 2, 3]);
    expect(new Set(first.map(({ biteId }) => biteId)).size).toBe(3);
    const reply = first[2].biteId;
    const seen = new Map([[reply, "2026-12-26"]]);
    expect(proposeDishes({ ...diner, seen })[2].biteId).toBe(reply === "pay" ? "order" : "pay");
    expect(proposeDishes({ ...diner, feed: [[], [], []] })).toEqual([]);
  });

  test("may leave syllables out, unlike Cantonese and Mandarin, and then has none to hide or score", () => {
    const steps = stepsFor(BiteItem.parse(bite("order", "speak")), [], openPool);
    expect(steps.map((step) => (step.type === "choose" ? step.ask : step.type))).toEqual(["learn", "recall", "reply"]);
    for (const lane of starterLanguages) expect(BiteItem.safeParse(bite("order", "speak", lane)).success).toBe(false);
  });
});
