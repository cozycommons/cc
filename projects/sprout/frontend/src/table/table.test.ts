import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { TableDetail } from "../../../src/contracts/table.ts";
import { BiteItem, BitesManifest } from "../../../src/contracts/watch.ts";
import { dishFor, feedPool, proposeDishes, receipt, scoreOf, stepsFor } from "./bites";
import { coreNode } from "../graph/core";
import { dishOfDay, openPool, starterBites } from "./openBites";

const fixture = BitesManifest.parse(JSON.parse(readFileSync("tests/fixtures/bites.json", "utf8")));
const open = openPool;
const feed = feedPool(fixture.bites);
const diner = { feed, open, lane: "cantonese" as const, kids: false, day: "2026-12-24", seed: "table 2026-12-24" };

describe("table bites", () => {
  test("every open bite satisfies the bite contract in both lanes", () => {
    for (const [slot, bites] of open.entries()) {
      for (const bite of bites) expect(() => BiteItem.parse(bite), `${slot} ${bite.id}`).not.toThrow();
      expect(new Set(bites.map((bite) => bite.lane)), `slot ${slot + 1}`).toEqual(new Set(["cantonese", "mandarin"]));
    }
  });

  test("everyone proposes the same dishes and prefers shared clips", () => {
    const dishes = proposeDishes(diner);
    expect(dishes).toEqual(proposeDishes(diner));
    expect(dishes.map((dish) => dish.slot)).toEqual([1, 2, 3]);
    expect(dishes[0].biteId).toBe("the-last-egg-waffle");
  });

  test("a library without clips fills the first bite with a culture bite and never repeats one", () => {
    const cultural = ["morning-tea", "lucky-oranges"].map((id): BiteItem => ({ ...open[0][0], id }));
    const dishes = proposeDishes({ ...diner, feed: feedPool(cultural) });
    expect(new Set(dishes.slice(0, 2).map((dish) => dish.biteId))).toEqual(new Set(["morning-tea", "lucky-oranges"]));
    const [first, second] = proposeDishes({ ...diner, feed: feedPool(cultural.slice(0, 1)) });
    expect(first.biteId).toBe("morning-tea");
    expect(second.biteId).toMatch(/^family-/);
  });

  test("today's bites lean toward the pattern the road is on", () => {
    const dishes = proposeDishes({ ...diner, feed: feedPool([]), prefer: ["syun3-laa1"] });
    expect(dishes[0].biteId).toBe("family-beach-tomorrow");
    expect(dishes[2].biteId).toBe("family-spilled-soup");
  });

  test("a bite that uses a word from a finished story comes first, and one character is not enough", () => {
    const clipless = { ...diner, feed: feedPool([]) };
    const [plain] = proposeDishes(clipless);
    const usesWord = open[0].find((bite) => bite.lane === "cantonese" && bite.id !== plain.biteId && bite.kind !== "clip" && bite.phrases.some(({ text }) => text.length > 1));
    if (!usesWord || usesWord.kind === "clip") throw new Error("no bite to test with");
    const word = usesWord.phrases.find(({ text }) => text.length > 1)!.text;
    const [chosen] = proposeDishes({ ...clipless, met: [word] });
    expect(open[0].find(({ id }) => id === chosen.biteId)).toMatchObject({ phrases: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(word) })]) });
    expect(proposeDishes({ ...clipless, met: [word[0]] })[0].biteId).toBe(plain.biteId);
  });

  test("the starter bites give fourteen different days, starting on a Monday", () => {
    const days = Array.from({ length: 14 }, (_, i) => new Date(Date.UTC(2026, 11, 21 + i)).toISOString().slice(0, 10)).map((day) =>
      [1, 2, 3].map((slot) => dishOfDay(slot, "cantonese", day).id),
    );
    expect(days[0]).toEqual(["family-no-sneaking-bites", "family-call-grandpa", "family-spilled-soup"]);
    expect(days[6]).toEqual(["family-your-dads-smile", "family-not-that-spicy", "family-four-hour-soup"]);
    expect(new Set(days.flat()).size).toBe(42);
    expect(dishOfDay(1, "cantonese", "2027-01-04").id).toBe("family-no-sneaking-bites");
    for (const dish of Object.values(starterBites).flat(2)) {
      for (const tag of dish.patternTags) expect(coreNode(`pattern:${tag}`), `${dish.id} ${tag}`).toBeTruthy();
    }
  });

  test("shows Taiwan readings and spoken tone changes", () => {
    const readings = open.flat().flatMap((bite) =>
      bite.kind === "clip" ? [] : bite.phrases.map((phrase) => phrase.syllables.map(({ char, reading }) => char + reading).join(" ")),
    );
    expect(readings.some((line) => line.includes("一yì 杯bēi"))).toBe(true);
    expect(readings.some((line) => line.includes("一yí 份fèn"))).toBe(true);
    expect(readings.some((line) => line.includes("垃lè 圾sè"))).toBe(true);
  });

  test("played bites wait their turn: unseen first, then the oldest, and never because of today", () => {
    const starters = { ...diner, feed: feedPool([]), prefer: ["syun3-laa1"] };
    const played = (days: Record<string, string>) => proposeDishes({ ...starters, seen: new Map(Object.entries(days)) })[0].biteId;
    const [first, ...rest] = open[0].filter((bite) => bite.lane === "cantonese").map((bite) => bite.id);
    const all = Object.fromEntries([first, ...rest].map((id, i) => [id, `2026-12-${String(10 + i)}`]));
    expect(played({ "family-beach-tomorrow": "2026-12-23" })).not.toBe("family-beach-tomorrow");
    expect(played({ "family-beach-tomorrow": "2026-12-24" })).toBe("family-beach-tomorrow");
    expect(played(all)).toBe(first);
    const clip = proposeDishes(diner)[0].biteId;
    expect(proposeDishes({ ...diner, seen: new Map([[clip, "2026-12-23"]]) })[0].biteId).not.toBe(clip);
  });

  test("no exercise comes twice in a row inside a bite", () => {
    for (const bite of [...open.flat(), ...fixture.bites]) {
      const asks = stepsFor(bite, bite.kind === "clip" ? [] : bite.phrases, open).map((step) => (step.type === "choose" ? step.ask : step.type));
      asks.forEach((ask, i) => expect(ask, `${bite.id} ${i}`).not.toBe(asks[i - 1]));
    }
  });

  test("a member without the family's clips gets an open dish for the same slot", () => {
    const [clip] = proposeDishes(diner);
    expect(dishFor(clip, diner)).toMatchObject({ substituted: false, bite: { kind: "clip" } });
    const without = dishFor(clip, { ...diner, feed: feedPool([]) });
    expect(without?.substituted).toBe(true);
    expect(open[0].map((bite) => bite.id)).toContain(without?.bite.id);
  });

  test("a child gets a kid-safe dish when the family picked one that is not", () => {
    const grown: BiteItem = { ...open[1][0], id: "grown-ups", kidSafe: false };
    const dish = { slot: 2, biteId: grown.id, title: grown.title };
    const shared = { ...diner, feed: feedPool([grown]) };
    expect(dishFor(dish, shared)).toEqual({ bite: grown, substituted: false });
    expect(dishFor(dish, { ...shared, kids: true })).toMatchObject({ substituted: true, bite: { kidSafe: true } });
  });

  test("each graded step has exactly one right answer, and reply bites climb five steps", () => {
    for (const bite of open.flat()) {
      const steps = stepsFor(bite, [], open);
      for (const step of steps) {
        if (step.type !== "choose") continue;
        expect(step.options.filter((option) => option.correct), bite.id).toHaveLength(1);
        expect(new Set(step.options.map((option) => option.id)).size).toBe(step.options.length);
      }
    }
    const reply = open[2].find((bite) => bite.kind === "speak")!;
    const steps = stepsFor(reply, [], open);
    expect(steps.map((step) => (step.type === "choose" ? step.ask : step.type))).toEqual([
      "learn", "blank", "recall", "reply", "say",
    ]);
    const right = Object.fromEntries(
      steps.flatMap((step, i) => (step.type === "choose" ? [[i, step.options.find((o) => o.correct)!.id]] : [])),
    );
    expect(scoreOf(steps, right)).toBe(1);
    expect(scoreOf(steps, {})).toBe(0);
  });

  test("the receipt is plain text with no invite link", () => {
    const me = "10000000-0000-4000-8000-000000000001";
    const table = TableDetail.parse({
      id: "20000000-0000-4000-8000-000000000001", name: "Sunday yum cha", tz: "Asia/Hong_Kong", createdBy: me,
      createdAt: "2026-12-24T00:00:00Z", day: "2026-12-24",
      members: [{ userId: me, seat: 1, displayName: "Ma", avatarId: "panda", joinedAt: "2026-12-24T00:00:00Z" }],
      bites: proposeDishes(diner),
      completions: [{ slot: 1, userId: me, score: 1, completedAt: "2026-12-24T00:00:00Z" }],
    });
    const text = receipt(table, me);
    expect(text).toContain("Ma finished 1 of 3 bites");
    expect(text).not.toContain("http");
  });
});
