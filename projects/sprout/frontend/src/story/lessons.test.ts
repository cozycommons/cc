import { describe, expect, test } from "vitest";
import { isPicture } from "./art/Picture";
import { levelName } from "../../../src/levels/start.ts";
import { coreNode } from "../graph/core";
import { stories, storiesFor, storyKey } from "./catalog";
import { lessons } from "./lessons";
import { spacedPinyin, syllablesOf } from "./lines";
import type { Beat, Lesson, Line, Story, StoryLane } from "./types";

const isLine = (value: unknown): value is Line =>
  typeof value === "object" && value !== null && "text" in value && "reading" in value && "english" in value;

/** Every value in a story, however deep, with the name it was stored under. */
function walk(value: unknown, visit: (key: string, value: unknown) => void, key = ""): void {
  visit(key, value);
  if (Array.isArray(value)) value.forEach((entry) => walk(entry, visit, key));
  else if (typeof value === "object" && value !== null) Object.entries(value).forEach(([name, entry]) => walk(entry, visit, name));
}

function linesOf(story: Story): Line[] {
  const found: Line[] = [];
  walk(story, (_, value) => {
    if (isLine(value)) found.push(value);
  });
  return found;
}

function picturesOf(lesson: Lesson, story: Story): string[] {
  const found = [lesson.cover as string];
  walk(story, (key, value) => {
    if ((key === "picture" || key === "scene") && typeof value === "string") found.push(value);
  });
  return found;
}

const plays = lessons.flatMap((lesson) => lesson.lanes.map((lane) => ({ lesson, lane, story: lesson.story(lane) })));
const named = plays.map((play) => [`${play.lesson.number} ${play.lesson.title} (${play.lane})`, play] as const);

describe("the first chapter", () => {
  test("has the six lessons, each in its own languages", () => {
    const of = (lane: StoryLane) => lessons.filter((lesson) => lesson.lanes.includes(lane)).map((lesson) => lesson.number);
    expect(of("cantonese")).toEqual([1, 2, 3]);
    expect(of("mandarin")).toEqual([2, 4, 5, 7]);
    expect(new Set(lessons.map((lesson) => lesson.id)).size).toBe(lessons.length);
    expect(new Set(plays.map(({ lesson, lane }) => storyKey(lesson, lane))).size).toBe(plays.length);
    expect(lessons.find((lesson) => lesson.number === 7)?.level).toBe(2);
  });

  test("Home's list and the lessons are the same stories, under the names of the level check", () => {
    expect(lessons.map(({ id }) => id)).toEqual(stories.map(({ id }) => id));
    expect([...new Set(stories.map(({ level }) => levelName(level)))]).toEqual(["They Answer You", "They Feed You"]);
  });

  test("puts a child's lessons first for a child and last for a grown-up", () => {
    expect(storiesFor("cantonese", true).map((lesson) => lesson.number)).toEqual([3, 1, 2]);
    expect(storiesFor("cantonese", false).map((lesson) => lesson.number)).toEqual([1, 2, 3]);
    expect(storiesFor("mandarin", true).map((lesson) => lesson.number)).toEqual([4, 2, 5, 7]);
    expect(storiesFor("mandarin", false).map((lesson) => lesson.number)).toEqual([2, 5, 4, 7]);
  });
});

describe.each(named)("%s", (_, { lesson, lane, story }) => {
  test("every line has text, a reading for each character, and English", () => {
    const lines = linesOf(story);
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) {
      expect(line.text.trim(), "text").not.toBe("");
      expect(line.reading.trim(), `reading of ${line.text}`).not.toBe("");
      expect(line.english.trim(), `English of ${line.text}`).not.toBe("");
      const syllables = syllablesOf(lane, line);
      expect(syllables, `${line.text} / ${line.reading}`).not.toBeNull();
      for (const { tone } of syllables ?? []) expect(tone, `tone in ${line.reading}`).toBeGreaterThan(0);
    }
  });

  test("every picture exists", () => {
    const pictures = picturesOf(lesson, story);
    expect(pictures.length).toBeGreaterThan(8);
    for (const id of pictures) expect(isPicture(id), id).toBe(true);
  });

  test("every beat can be played", () => {
    const ids = story.beats.map((beat) => beat.id);
    expect(new Set(ids).size, "beat ids").toBe(ids.length);
    const kept = new Set(story.shelf?.items.map((item) => item.id));
    for (const beat of story.beats) {
      if (beat.kind === "guess") {
        expect(beat.choices.length, beat.id).toBeGreaterThanOrEqual(2);
        expect(beat.choices.filter((choice) => choice.right).length, `${beat.id} right answers`).toBe(1);
        for (const choice of beat.choices) expect(choice.picture ?? choice.word, `${beat.id} ${choice.id}`).toBeDefined();
        expect(new Set(beat.choices.map((choice) => choice.id)).size, beat.id).toBe(beat.choices.length);
      }
      if (beat.kind === "reply") {
        expect(beat.choices.some((choice) => !choice.again), `${beat.id} has a way on`).toBe(true);
        for (const { keeps } of beat.choices) if (keeps) expect(kept.has(keeps), `${keeps} has a place on the shelf`).toBe(true);
      }
      if (beat.kind === "order") {
        expect(beat.dishes.map((dish) => dish.id), beat.id).toContain(beat.want);
        for (const dish of beat.dishes) expect(kept.has(dish.id), `${dish.id} has a place on the shelf`).toBe(true);
      }
      if (beat.kind === "order" || beat.kind === "collect") {
        const pairs = beat.kind === "order" ? [beat.dishes] : beat.pairs;
        for (const [a, b] of pairs) {
          const [first, second] = [syllablesOf(lane, a.line) ?? [], syllablesOf(lane, b.line) ?? []];
          expect(first.length, `${a.id} and ${b.id} are the same length`).toBe(second.length);
          const differing = first.filter((syllable, index) => syllable.reading !== second[index].reading);
          expect(differing.length, `${a.id} and ${b.id} differ`).toBeGreaterThan(0);
          for (const dish of [a, b]) if (dish.said) expect(dish.said.length, dish.id).toBe(differing.length);
        }
      }
      if (beat.kind === "tune") {
        for (const tune of beat.tunes) {
          const size = syllablesOf(lane, tune.line)?.length ?? 0;
          for (const mark of tune.marks) expect(mark, `${beat.id} mark`).toBeLessThan(size);
          if (tune.said) expect(tune.said.length, beat.id).toBe(tune.marks.length);
        }
      }
    }
  });

  test("the learner speaks, guesses before any explanation, and leaves with a line", () => {
    const kinds = story.beats.map((beat) => beat.kind);
    const speaking: Beat["kind"][] = ["say", "reply", "order", "collect", "hide"];
    expect(kinds.some((kind) => speaking.includes(kind))).toBe(true);
    const firstGuess = kinds.findIndex((kind) => kind === "guess" || kind === "order");
    const firstTune = kinds.indexOf("tune");
    expect(firstGuess).toBeGreaterThan(-1);
    if (firstTune !== -1) expect(firstGuess).toBeLessThan(firstTune);
    expect(story.tonight.lines.length).toBeGreaterThan(0);
    expect(story.reply.filter((answer) => answer.later).length).toBe(1);
    expect(story.reply.length).toBe(4);
    expect(new Set(story.reply.map((answer) => answer.id)).size).toBe(4);
  });

  test("keeps the words on screen few", () => {
    const words: string[] = [lesson.hook, story.tonight.ask];
    walk(story, (key, value) => {
      if ((key === "ask" || key === "note" || key === "move" || key === "name") && typeof value === "string") words.push(value);
    });
    for (const text of words) expect(text.length, text).toBeLessThanOrEqual(64);
  });
});

describe.each(named)("the words met in %s", (_, { lesson, lane, story }) => {
  test("each is said in the story, with that reading", () => {
    const words = lesson.words[lane] ?? [];
    expect(words.length).toBeGreaterThan(0);
    for (const { text, reading } of words) {
      const found = linesOf(story).some((line) => {
        const syllables = syllablesOf(lane, line) ?? [];
        const at = syllables.map(({ char }) => char).join("").indexOf(text);
        return at !== -1 && syllables.slice(at, at + text.length).map((syllable) => syllable.reading).join(" ") === reading;
      });
      expect(found, `${text} ${reading}`).toBe(true);
    }
    for (const pair of lesson.tonePairs ?? []) expect(coreNode(`tone_pair:${pair}`), pair).toBeTruthy();
  });
});

describe("pinyin written as whole words", () => {
  test.each([
    ["wǒ yào shuǐjiǎo", "wǒ yào shuǐ jiǎo"],
    ["shì ěrduǒ", "shì ěr duǒ"],
    ["bīngqílín yào jiārè ma", "bīng qí lín yào jiā rè ma"],
    ["huānyíng guānglín", "huān yíng guāng lín"],
    ["nín hǎo, qǐngwèn yào diǎn shénme", "nín hǎo qǐng wèn yào diǎn shén me"],
    ["yígòng qīshíwǔ kuài", "yí gòng qī shí wǔ kuài"],
    ["zhè shì yǎnjīng", "zhè shì yǎn jīng"],
    ["ō, duì o", "ō duì o"],
  ])("%s", (written, spaced) => {
    expect(spacedPinyin(written)).toBe(spaced);
  });
});
