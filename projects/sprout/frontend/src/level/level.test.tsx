import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Line, LineResult } from "../../../src/contracts/levels.ts";
import type { LaneLevels } from "../../../src/contracts/levels.ts";
import { lineState, type Levels } from "../../../src/levels/start.ts";
import type { PhrasePack } from "../api";
import { firstPack } from "../components/SpeakView";
import { journeyOf, stops } from "../journey/stops";
import { proposeDishes } from "../table/bites";
import { openPool } from "../table/openBites";
import { dueSession, studyItem } from "../words/session";
import { bank } from "./bank";
import { probesFor } from "./probes";
import { ProbeRun } from "./ProbeRun";
import { LevelsProvider, levelsNow } from "./useLevels";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

const DAY = "2026-12-28";
const at = (level: number, source: LineResult["source"] = "measured"): LineResult => ({ level, source, note: "" });
const lane = (levels: Partial<Levels>, player: "adult" | "child" = "adult"): LaneLevels => {
  const of = (line: Line) => lineState(levels[line] ?? at(0), DAY);
  return { lines: { ear: of("ear"), mouth: of("mouth"), tune: of("tune"), eyes: of("eyes") }, check: { player, background: "none", speaks_other: false, day: DAY } };
};
const all = { hear: true, speak: true };

describe("where the road starts", () => {
  const states = (shown: number | null, mastery: (id: string) => 0 | 1 | 2 = () => 0, marks = {}) =>
    journeyOf("cantonese", marks, mastery, shown).map(({ stop, state }) => [stop.id, state] as const);
  const active = (shown: number | null) => states(shown).find(([, state]) => state === "active")?.[0];

  test("nobody checked, nothing changes", () => {
    expect(states(null).map(([, state]) => state)).toEqual(["active", ...stops.slice(1).map(() => "upcoming")]);
  });

  test("a shown level moves the start past what is known, and never calls it done", () => {
    expect(active(2)).toBe("give-reasons");
    expect(active(3)).toBe("family-catch-up");
    const known = journeyOf("cantonese", {}, () => 0, 2).filter(({ state }) => state === "assumed");
    expect(known.map(({ stop }) => stop.level).every((level) => level <= 2)).toBe(true);
    expect(known.every(({ share, spoken }) => share === 0 && spoken === 0)).toBe(true);
    expect(states(5).filter(([, state]) => state === "active")).toHaveLength(1);
  });

  test("progress the learner already has always wins", () => {
    const [first, second] = stops;
    const mastery = (id: string) => (first.cantonese.nodes.includes(id) ? 2 : second.cantonese.nodes.includes(id) ? 1 : 0) as 0 | 1 | 2;
    expect(states(3, mastery).slice(0, 2)).toEqual([[first.id, "done"], [second.id, "active"]]);
    expect(states(3, () => 0, { [`cantonese-${first.id}`]: "skipped" })[0][1]).toBe("skipped");
  });
});

describe("what comes first", () => {
  test("the practice pack is the learner's level, or the nearest below", () => {
    const packs = [1, 1, 2, 4].map((band, i) => ({ id: `${i}`, band }) as PhrasePack);
    expect([null, 1, 2, 3, 5].map((band) => firstPack(packs, band)?.id)).toEqual(["0", "0", "2", "2", "3"]);
    expect(firstPack([], 2)).toBeNull();
  });

  test("while new words wait, old ones come back, and a learner with only new words still gets them", () => {
    const card = (id: string, reps: number, due_at: number) =>
      studyItem({ id, reps, due_at, canto_trad: id, canto_jyutping: "", mando_trad: "", mando_pinyin: "", english: id } as Parameters<typeof studyItem>[0], null, "cantonese");
    const ids = (items: ReturnType<typeof studyItem>[], wait: boolean) => dueSession(items, [], 100, wait).map((item) => item.card.id);
    const [fresh, old, later] = [card("new", 0, 1), card("old", 1, 50), card("later", 1, 500)];
    expect(ids([fresh, old, later], false)).toEqual(["new", "old"]);
    expect(ids([fresh, old, later], true)).toEqual(["old"]);
    expect(ids([fresh, later], true)).toEqual(["later"]);
    expect(ids([fresh], true)).toEqual(["new"]);
    expect(ids([later], true)).toEqual([]);
  });

  test("today's bites leave out what the learner knows, while there is anything else", () => {
    const diner = { feed: [[], [], []] as typeof openPool, open: openPool, lane: "cantonese" as const, kids: false, day: DAY, seed: "me" };
    const tagsOf = (id: string) => openPool.flat().find((bite) => bite.id === id)!.patternTags;
    const known = proposeDishes(diner).flatMap(({ biteId }) => tagsOf(biteId));
    expect(known.length).toBeGreaterThan(0);
    expect(proposeDishes({ ...diner, known }).flatMap(({ biteId }) => tagsOf(biteId)).filter((tag) => known.includes(tag))).toEqual([]);
    const all = openPool.flat().flatMap(({ patternTags }) => patternTags);
    expect(proposeDishes({ ...diner, known: all })).toHaveLength(3);
  });

  test("bites already played come back first, and only while new words wait", () => {
    const diner = { feed: [[], [], []] as typeof openPool, open: openPool, lane: "cantonese" as const, kids: false, day: DAY, seed: "me" };
    const [first] = proposeDishes(diner);
    const seen = new Map([[first.biteId, "2026-12-20"]]);
    expect(proposeDishes({ ...diner, seen })[0].biteId).not.toBe(first.biteId);
    expect(proposeDishes({ ...diner, seen, oldFirst: true })[0].biteId).toBe(first.biteId);
  });
});

describe("the quiet items", () => {
  test("every level has enough lines to pick from, with three different meanings", () => {
    for (const { lines, characters } of Object.values(bank)) {
      expect(lines).toHaveLength(6);
      for (const level of [...lines, ...characters]) {
        expect(level.length).toBeGreaterThanOrEqual(5);
        expect(new Set(level.map(([, , english]) => english)).size).toBe(level.length);
        for (const [text, reading, english] of level) expect(text && reading && english).toBeTruthy();
      }
    }
  });

  test("one from above and one from below, on each line in use, a few at a time", () => {
    const levels = lane({ ear: at(2), mouth: at(1), tune: at(1), eyes: at(1) });
    const every = probesFor(levels, "cantonese", DAY, all, 99);
    expect(every.map(({ ask }) => `${ask.line} ${ask.kind} ${ask.level}`).sort()).toEqual([
      "ear floor 2", "ear reach 4", "eyes floor 1", "eyes reach 3", "mouth floor 1", "mouth reach 3", "tune floor 1", "tune reach 3",
    ]);
    expect(probesFor(levels, "cantonese", DAY, all, 2)).toHaveLength(2);
  });

  test("never asks for a voice, a microphone or reading that is not there", () => {
    const lines = (levels: LaneLevels, can = all) => new Set(probesFor(levels, "mandarin", DAY, can, 99).map(({ ask }) => ask.line));
    expect(lines(lane({ eyes: { level: 0, source: "told", note: "skipped" } }), { hear: true, speak: false })).toEqual(new Set(["ear", "tune"]));
    expect(lines(lane({}, "child"))).toEqual(new Set(["ear", "tune"]));
    expect(lines(lane({}), { hear: false, speak: false })).toEqual(new Set(["eyes"]));
  });

  test("a missed item comes back, and the lines asked today wait", () => {
    const levels = lane({ ear: at(2) });
    const text = bank.cantonese.lines[1][7][0];
    levels.lines.ear.revisit = [`ear:${text}`];
    expect(probesFor(levels, "cantonese", DAY, all, 99).find(({ ask }) => ask.line === "ear" && ask.kind === "floor")?.item).toBe(`ear:${text}`);
    levels.lines.ear.floor_day = DAY;
    expect(probesFor(levels, "cantonese", DAY, all, 99).some(({ ask }) => ask.line === "ear" && ask.kind === "floor")).toBe(false);
  });
});

describe("answering a quiet item", () => {
  async function run(react: (screen: HTMLElement, wait: (ms: number) => Promise<void>) => Promise<void>) {
    vi.useFakeTimers();
    vi.stubGlobal("SpeechSynthesisUtterance", class { onend: (() => void) | null = null; constructor(readonly text: string) {} });
    vi.stubGlobal("speechSynthesis", {
      getVoices: () => [{ lang: "zh-HK" }], cancel() {},
      speak: (utterance: { onend: (() => void) | null }) => setTimeout(() => utterance.onend?.(), 200),
    });
    const levels = lane({ ear: at(2), eyes: { level: 0, source: "told", note: "skipped" } });
    levels.lines.ear.floor_day = DAY;
    levels.lines.tune.reach_day = DAY;
    levels.lines.tune.floor_day = DAY;
    const report = vi.fn(async () => {});
    const box = document.body.appendChild(document.createElement("div"));
    const root = createRoot(box);
    const done = vi.fn();
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await act(async () => root.render(
      <LevelsProvider value={levelsNow(levels, report, DAY)}><ProbeRun lane="cantonese" readingMode="both" onDone={done} /></LevelsProvider>,
    ));
    await wait(300);
    await react(box, wait);
    await act(async () => root.unmount());
    box.remove();
    vi.useRealTimers();
    return { report: report.mock.calls.map(([event]: unknown[]) => event as { hit: boolean; kind: string; line: string }), done };
  }
  const right = (box: HTMLElement) => {
    const [english] = bank.cantonese.lines[3].filter(([, , meaning]) => [...box.querySelectorAll(".tb-option")].some((option) => option.textContent === meaning)).map(([, , meaning]) => meaning);
    expect(english).toBeTruthy();
    const probe = probesFor({ ...lane({ ear: at(2) }) }, "cantonese", DAY, all, 99).find(({ ask }) => ask.line === "ear" && ask.kind === "reach")!;
    return [...box.querySelectorAll<HTMLButtonElement>(".tb-option")].find((option) => option.textContent === probe.line![2])!;
  };
  const press = (button: HTMLElement) => act(async () => button.click());

  test("right, at once and with no replay is a hit", async () => {
    const { report } = await run(async (box) => press(right(box)));
    expect(report).toMatchObject([{ line: "ear", kind: "reach", hit: true }]);
  });

  test("a replay, a slow answer or a wrong one is a miss", async () => {
    const replay = await run(async (box) => { await press(box.querySelector<HTMLElement>(".lv-play")!); await press(right(box)); });
    const slow = await run(async (box, wait) => { await wait(4_500); await press(right(box)); });
    const wrong = await run(async (box) => press([...box.querySelectorAll<HTMLElement>(".tb-option")].find((option) => option !== right(box))!));
    expect([replay, slow, wrong].map(({ report }) => report[0].hit)).toEqual([false, false, false]);
  });
});
