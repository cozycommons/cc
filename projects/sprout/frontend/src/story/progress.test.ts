import { beforeEach, describe, expect, test } from "vitest";
import { learnerStorage } from "../learnerStorage";
import { doorOf, dayOf, forgetStory, loadStory, saveLesson, type StoryProgress } from "./progress";

const door = (progress: StoryProgress, today: string, kids = false) => {
  const found = doorOf("cantonese", kids, progress, today);
  return found && { kind: found.kind, lesson: found.lesson.id, ...(found.kind === "tonight" ? { next: found.next?.id ?? null } : {}) };
};

describe("what Home opens with", () => {
  test("a new learner is offered the first story, and a child the child's story", () => {
    expect(door({}, "2026-03-02")).toEqual({ kind: "play", lesson: "one-word" });
    expect(door({}, "2026-03-02", true)).toEqual({ kind: "play", lesson: "phone-hiding" });
    expect(doorOf("mandarin", false, {}, "2026-03-02")?.lesson.id).toBe("captain-obvious");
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

  test("with every story played, the latest line stays up", () => {
    const done = { done: "2026-03-02", reply: "said", replyOn: "2026-03-03" };
    const progress = { "cantonese-one-word": done, "cantonese-captain-obvious": done, "cantonese-phone-hiding": { ...done, done: "2026-03-04", replyOn: "2026-03-05" } };
    expect(door(progress, "2026-03-09")).toEqual({ kind: "tonight", lesson: "phone-hiding", next: null });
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

  test("names a day in the learner's own time zone", () => {
    expect(dayOf(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
    expect(dayOf(new Date(2026, 11, 31, 0, 1))).toBe("2026-12-31");
  });
});
