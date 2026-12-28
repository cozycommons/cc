import { beforeEach, describe, expect, test } from "vitest";
import { learnerStorage } from "../learnerStorage";
import { JourneyMarks } from "../../../src/contracts/words.ts";
import { stories } from "./catalog";
import { mergeStory, storyInMarks, withStoryMark } from "./marks";
import { doorOf, forgetStory, loadStory, nextStory, saveLesson, wordsMet, type Learner, type StoryProgress } from "./progress";

const learner = (of: Partial<Learner> = {}): Learner => ({ lane: "cantonese", kids: false, missions: 1, ...of });
const door = (progress: StoryProgress, today: string, of: Partial<Learner> = {}) => {
  const found = doorOf(learner(of), progress, today);
  return found && { kind: found.kind, lesson: found.story.id, ...(found.kind === "tonight" ? { next: found.next?.id ?? null } : {}) };
};

describe("what Home opens with", () => {
  test("a new learner is offered the first story, and a child the child's story", () => {
    expect(door({}, "2026-03-02")).toEqual({ kind: "play", lesson: "one-word" });
    expect(door({}, "2026-03-02", { kids: true })).toEqual({ kind: "play", lesson: "phone-hiding" });
    expect(door({}, "2026-03-02", { lane: "mandarin" })?.lesson).toBe("captain-obvious");
  });

  test("the day a story is finished, its line for tonight stays up", () => {
    const progress = { "cantonese-one-word": { done: "2026-03-02" } };
    expect(door(progress, "2026-03-02")).toEqual({ kind: "tonight", lesson: "one-word", next: "captain-obvious" });
  });

  test("the next day opens with: what did they say back?", () => {
    const progress = { "cantonese-one-word": { done: "2026-03-02" } };
    expect(door(progress, "2026-03-03")).toEqual({ kind: "reply", lesson: "one-word" });
    expect(door(progress, "2026-03-20")).toEqual({ kind: "reply", lesson: "one-word" });
  });

  test("once answered, the next story is offered", () => {
    const progress = { "cantonese-one-word": { done: "2026-03-02", reply: "said", replyOn: "2026-03-03" } };
    expect(door(progress, "2026-03-03")).toEqual({ kind: "play", lesson: "captain-obvious" });
  });

  test("'Not yet' is asked again on a later day, twice at most", () => {
    const waiting = { done: "2026-03-02", reply: "later", replyOn: "2026-03-03", waits: 1 };
    expect(door({ "cantonese-one-word": waiting }, "2026-03-03")?.kind).toBe("play");
    expect(door({ "cantonese-one-word": waiting }, "2026-03-04")).toEqual({ kind: "reply", lesson: "one-word" });
    expect(door({ "cantonese-one-word": { ...waiting, replyOn: "2026-03-04", waits: 2 } }, "2026-03-09")?.kind).toBe("play");
  });

  test("playing a story again asks about it again", () => {
    const progress = { "cantonese-one-word": { done: "2026-03-05", reply: "said", replyOn: "2026-03-03" } };
    expect(door(progress, "2026-03-05")?.kind).toBe("tonight");
    expect(door(progress, "2026-03-06")).toEqual({ kind: "reply", lesson: "one-word" });
  });

  test("another language's stories are not asked about", () => {
    expect(door({ "mandarin-waiter": { done: "2026-03-02" } }, "2026-03-03")).toEqual({ kind: "play", lesson: "one-word" });
  });

  test("with every fitting story played, the first place goes to today's bites", () => {
    const done = { done: "2026-03-02", reply: "said", replyOn: "2026-03-03" };
    const progress = { "cantonese-one-word": done, "cantonese-captain-obvious": { ...done, done: "2026-03-04", replyOn: "2026-03-05" } };
    expect(door(progress, "2026-03-04")).toEqual({ kind: "tonight", lesson: "captain-obvious", next: null });
    expect(door(progress, "2026-03-09")).toBeNull();
  });
});

describe("the story that fits", () => {
  const first = (of: Partial<Learner>, progress: StoryProgress = {}) => nextStory(learner(of), progress)?.id ?? null;

  test("someone who can already get an answer is not handed the first stories", () => {
    expect(first({ missions: 2 })).toBeNull();
    expect(first({ lane: "mandarin", missions: 2 })).toBe("waiter");
    expect(first({ lane: "mandarin", missions: 3 })).toBeNull();
  });

  test("a grown-up is not handed a child's game, and a child is not handed the kiss", () => {
    const [one, obvious] = [{ done: "2026-03-01" }, { done: "2026-03-02" }];
    expect(first({}, { "cantonese-one-word": one, "cantonese-captain-obvious": obvious })).toBeNull();
    expect(first({ kids: true }, { "cantonese-phone-hiding": one })).toBe("one-word");
    expect(first({ lane: "mandarin", kids: true, missions: 2 })).toBe("dad-is-wrong");
    expect(first({ lane: "mandarin", kids: true, missions: 2 }, { "mandarin-dad-is-wrong": one })).toBeNull();
    expect(first({ lane: "mandarin", kids: true, missions: 3 })).toBeNull();
    const all = { "mandarin-dad-is-wrong": one, "mandarin-captain-obvious": one, "mandarin-two-words": one };
    expect(first({ lane: "mandarin", kids: true }, all)).toBeNull();
    expect(first({ lane: "mandarin" }, all)).toBe("waiter");
  });

  test("a story opened from the list is still asked about the next day", () => {
    expect(door({ "cantonese-one-word": { done: "2026-03-02" } }, "2026-03-03", { missions: 4 })).toEqual({ kind: "reply", lesson: "one-word" });
  });

  test("the words of finished stories are known, in their own language", () => {
    const progress = { "cantonese-one-word": { done: "2026-03-02" }, "mandarin-two-words": { shelf: ["bag"] } };
    expect(wordsMet("cantonese", progress)).toEqual(["唔該", "多謝"]);
    expect(wordsMet("mandarin", progress)).toEqual([]);
  });
});

describe("story progress in the learner's preferences", () => {
  const road = { "cantonese-aha-moments": "known", "mandarin-let-it-go": "skipped" } as const;

  test("comes back as it was, beside the road's own marks", () => {
    const finished = withStoryMark(road, "cantonese-captain-obvious", { done: "2026-03-02", shelf: ["a"] });
    expect(finished).toEqual({ ...road, "story-cantonese-captain-obvious-20260302": "known" });
    const answered = withStoryMark(finished, "cantonese-captain-obvious", { done: "2026-03-02", reply: "later", replyOn: "2026-03-03", waits: 1 });
    expect(answered).toEqual({ ...road, "story-cantonese-captain-obvious-20260302-later-20260303-1": "known" });
    expect(storyInMarks(answered)).toEqual({ "cantonese-captain-obvious": { done: "2026-03-02", reply: "later", replyOn: "2026-03-03", waits: 1 } });
  });

  test("fits the marks an older Sprout accepts, however long the story is played", () => {
    let marks: JourneyMarks = { ...road };
    for (const lane of ["cantonese", "mandarin"] as const) {
      for (const { id } of stories.filter(({ lanes }) => lanes.includes(lane))) {
        for (const day of ["2026-03-02", "2026-04-02"]) marks = withStoryMark(marks, `${lane}-${id}`, { done: day, reply: "puzzled", replyOn: day, waits: 2 });
      }
    }
    expect(JourneyMarks.parse(marks)).toEqual(marks);
    expect(Object.keys(marks)).toHaveLength(2 + 7);
  });

  test("nothing to say leaves the marks alone", () => {
    expect(withStoryMark(road, "cantonese-one-word", { shelf: ["a"] })).toBe(road);
    const marked = withStoryMark(road, "cantonese-one-word", { done: "2026-03-02" });
    expect(withStoryMark(marked, "cantonese-one-word", { done: "2026-03-02" })).toBe(marked);
    expect(storyInMarks({ ...road, "story-cantonese-one-word": "known", "story-french-one-word-20260302": "known" })).toEqual({});
  });

  test("the later record wins, and the shelf stays with its device", () => {
    const device = { "mandarin-waiter": { done: "2026-03-02", shelf: ["pillow"] }, "mandarin-two-words": { done: "2026-03-05" } };
    const followed = { "mandarin-waiter": { done: "2026-03-04" }, "mandarin-two-words": { done: "2026-03-01", reply: "said", replyOn: "2026-03-02" }, "mandarin-dad-is-wrong": { done: "2026-03-03" } };
    expect(mergeStory(device, followed)).toEqual({
      "mandarin-waiter": { done: "2026-03-04", shelf: ["pillow"] },
      "mandarin-two-words": { done: "2026-03-05" },
      "mandarin-dad-is-wrong": { done: "2026-03-03" },
    });
  });
});

describe("story progress on the device", () => {
  const learner = "10000000-0000-4000-8000-000000000001";
  beforeEach(() => {
    window.localStorage.clear();
    learnerStorage.setLearner(learner);
    forgetStory();
  });

  test("is kept with Sprout's own storage, one learner apart from another", () => {
    saveLesson(learner, "cantonese-one-word", { done: "2026-03-02" });
    saveLesson(learner, "cantonese-one-word", { shelf: ["a"] });
    forgetStory();
    expect(loadStory(learner)).toEqual({ "cantonese-one-word": { done: "2026-03-02", shelf: ["a"] } });
    expect(loadStory(null)).toEqual({});
    expect(JSON.parse(learnerStorage.getItem(`sprout:${learner}:story`) ?? "null")).toEqual({
      "cantonese-one-word": { done: "2026-03-02", shelf: ["a"] },
    });
  });

  test("ignores anything it did not write", () => {
    learnerStorage.setItem("sprout:local:story", JSON.stringify({ a: { done: "yesterday", reply: 4, shelf: "x", waits: -1 }, b: 7 }));
    expect(loadStory(null)).toEqual({ a: {}, b: {} });
    learnerStorage.setItem("sprout:local:story", "not json");
    expect(loadStory(null)).toEqual({});
  });

});
