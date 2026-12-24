import { afterEach, describe, expect, test, vi } from "vitest";
import { ExamplesIndex, FeedManifest, WatchClipV3 } from "../../../src/contracts/watch.ts";
import clipJson from "../../../tests/fixtures/clip.json";
import feedJson from "../../../tests/fixtures/feed.json";
import { clearFridgeDataCache } from "../fridgeData";
import { cueAt, hasCharacters, pageAt, resumeMs } from "./cues";
import { examplesFor, feedCards, filterOptions } from "./feed";
import { fetchFridgeBlob } from "./fridgeBlob";

const clip = WatchClipV3.parse(clipJson);
const base = FeedManifest.parse(feedJson);
const [first] = base.clips;
const feed: FeedManifest = {
  ...base,
  clips: [
    { ...first, clipId: "hard", band: 4, kidSafe: false, patternTags: ["seoi1-jin4", "kei4-sat6"] },
    first,
    { ...first, clipId: "taipei", lane: "mandarin", patternTags: [] },
  ],
};
const scope = { feed, lane: "cantonese", kidsOnly: false } as const;
const ids = (cards: { clipId: string }[]) => cards.map((card) => card.clipId);

describe("cues", () => {
  test.each([
    [0, 0, -1],
    [399, 0, -1],
    [400, 0, 0],
    [999, 0, 1],
    [1000, 0, 2],
    [2199, 0, 5],
    [2600, 0, 5],
    [2700, 1, 0],
    [3500, 1, 3],
    [7000, 2, 3],
  ])("at %i ms the active line is %i and the active word is %i", (ms, line, word) => {
    expect(cueAt(clip.lines, ms)).toEqual({ line, word });
  });

  test("closing a lookup resumes at the active line, or earlier for a word in the previous line", () => {
    const [one, two, three] = clip.lines;
    expect(resumeMs(two, two)).toBe(two.startMs);
    expect(resumeMs(two, three)).toBe(two.startMs);
    expect(resumeMs(two, one)).toBe(one.startMs);
  });

  test("one-character words have no Characters tab", () => {
    const words = clip.lines.flatMap((line) => line.words);
    const shown = words.filter((word) => hasCharacters(word, clip.lexicon[word.lexKey])).map((word) => word.text);
    expect(shown).toEqual(["其實", "雞蛋仔", "原來", "鍾意", "算啦"]);
    const [single] = words.filter((word) => word.text === "食");
    const entry = { ...clip.lexicon[single.lexKey], chars: [{ char: "食", reading: "sik6", gloss: "to eat", alsoIn: ["食飯"] }] };
    expect(hasCharacters(single, entry)).toBe(false);
  });

  test("a clip takes over at 60% visible, in either direction", () => {
    expect(pageAt(590, 1000, 0)).toBe(0);
    expect(pageAt(600, 1000, 0)).toBe(1);
    expect(pageAt(410, 1000, 1)).toBe(1);
    expect(pageAt(400, 1000, 1)).toBe(0);
    expect(pageAt(-80, 1000, 0)).toBe(0);
  });
});

describe("filters", () => {
  test("glue words with clips come first in the featured order", () => {
    expect(filterOptions(scope).map((option) => option.label)).toEqual(["All", "其實", "原來", "雖然", "算啦", "Kids"]);
    expect(filterOptions({ ...scope, lane: "mandarin" }).map((option) => option.label)).toEqual(["All", "Kids"]);
  });

  test("clips above the listener's level come later and glue words sort by their best moment", () => {
    expect(ids(feedCards({ ...scope, filter: "all", earBand: null }))).toEqual(["hard", "egg-waffle-stand"]);
    expect(ids(feedCards({ ...scope, filter: "all", earBand: 2 }))).toEqual(["egg-waffle-stand", "hard"]);
    expect(ids(feedCards({ ...scope, filter: "pattern:kei4-sat6", earBand: null }))).toEqual(["egg-waffle-stand", "hard"]);
  });

  test("the kids preset removes every clip that is not kid safe", () => {
    const kids = { ...scope, kidsOnly: true };
    expect(filterOptions(kids).map((option) => option.label)).toEqual(["Kids", "其實", "原來", "算啦"]);
    for (const { value } of filterOptions(kids)) {
      expect(ids(feedCards({ ...kids, filter: value, earBand: null }))).toEqual(["egg-waffle-stand"]);
    }
  });

  test("examples leave out this clip, unknown clips and unsafe clips for kids", () => {
    const lexKey = "cantonese:其實:kei4 sat6";
    const ref = (clipId: string) => ({ clipId, lineId: "l1", wordId: "l1w1", text: "其實", english: "actually", audioPath: `clips/${clipId}/line-l1.m4a` });
    const index = ExamplesIndex.parse({
      version: 1,
      entries: { [lexKey]: { total: 30, refs: [ref("egg-waffle-stand"), ref("hard"), ref("gone")] } },
    });
    const look = { feed, lexKey, clipId: "egg-waffle-stand", kidsOnly: false };
    expect(examplesFor(index, look)).toMatchObject({ otherClips: 29, refs: [{ clipId: "hard" }] });
    expect(examplesFor(index, { ...look, kidsOnly: true })).toBeNull();
    expect(examplesFor(null, look)).toBeNull();
  });
});

describe("fetchFridgeBlob", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearFridgeDataCache();
  });

  function stubFridge(statuses: number[]) {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url.replace(/^.*\/(?=ticket|warm|scene)/, ""));
      if (url.endsWith("/ticket")) return Response.json({ base_url: "https://files.example/c/", expires_at: "2099-01-01T00:00:00Z" });
      if (url.endsWith("/warm")) return Response.json({ items: [] });
      return new Response("video", { status: statuses.shift() ?? 200 });
    }));
    return calls;
  }

  test("warms a cold clip, then reads it, and renews an expired ticket", async () => {
    vi.useFakeTimers();
    const calls = stubFridge([503, 503, 410, 200]);
    const blob = fetchFridgeBlob("lib", "clips/a/scene.mp4", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await blob).size).toBe(5);
    expect(calls).toEqual(["ticket", "scene.mp4", "warm", "scene.mp4", "scene.mp4", "ticket", "scene.mp4"]);
  });

  test("gives up at once when the clip is missing", async () => {
    stubFridge([404]);
    await expect(fetchFridgeBlob("lib", "clips/a/scene.mp4", new AbortController().signal)).rejects.toThrow("404");
  });
});
