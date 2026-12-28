import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import type { UserPrefs, UserPrefsPatch } from "../../../src/contracts/words.ts";
import { dayOf as calendarDay } from "../../../src/levels/days.ts";
import { learnerStorage } from "../learnerStorage";
import { storyKey } from "./catalog";
import { lessons } from "./lessons";
import { doorOf, forgetStory, loadStory, nextStory, saveLesson, useStoryProgress } from "./progress";
import { StoryChapter, StoryDoor } from "./StoryHome";
import { StoryPlayer, type StoryPlayerProps } from "./StoryPlayer";
import { StoryStage } from "./StoryStage";
import type { StoryLane } from "./types";

const spoken = vi.hoisted(() => [] as string[]);
vi.mock("../speech", () => ({
  playPhraseAudio: vi.fn(async (_url: string | undefined, text: string) => void spoken.push(text)),
  stopSpeaking: vi.fn(),
}));
vi.mock("../clients/speech", () => ({ speechApi: { status: vi.fn(async () => ({ online: false })), score: vi.fn() } }));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  spoken.length = 0;
  window.localStorage.clear();
  learnerStorage.setLearner(null);
  forgetStory();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const all = <E extends Element = HTMLElement>(selector: string) => [...document.body.querySelectorAll<E>(selector)];
const stage = () => document.body.querySelector<HTMLElement>(".st-stage");
const text = () => stage()?.textContent ?? "";
const button = (name: string | RegExp) =>
  all<HTMLButtonElement>("button").find((node) => {
    const label = node.getAttribute("aria-label") ?? node.textContent?.trim() ?? "";
    return typeof name === "string" ? label === name : name.test(label);
  });

async function press(target: HTMLElement | undefined) {
  expect(target, "a button to press").toBeDefined();
  await act(async () => {
    target?.click();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function open(id: string, lane: StoryLane, props: Partial<StoryPlayerProps> = {}) {
  const lesson = lessons.find((entry) => entry.id === id)!;
  const calls = { onShelf: vi.fn(), onFinish: vi.fn(), onClose: vi.fn() };
  await act(async () => {
    root.render(<StoryPlayer lesson={lesson} lane={lane} prefs={defaultUserPrefs} shelf={[]} {...calls} {...props} />);
  });
  return { lesson, story: lesson.story(lane), ...calls };
}

/** Plays a story the way somebody with no microphone would, and counts the screens. */
async function playThrough(): Promise<number> {
  const tried = new Set<string>();
  for (let screens = 1; screens < 200; screens++) {
    const step = stage()?.dataset.step;
    if (step === "tonight") return screens;
    const enabled = (selector: string) => all<HTMLButtonElement>(`.st-stage ${selector}`).filter((node) => !node.disabled);
    const [next] = enabled(".st-next");
    const choices = enabled(".st-choice");
    const slots = enabled("button.st-slot:not([data-kept])");
    const at = `${document.body.querySelector<HTMLProgressElement>(".st-progress")?.value}`;
    if (enabled(".st-found").length > 0) await press(enabled(".st-found")[0]);
    else if (step === "collect" && slots.length > 0 && !next && choices.length === 0 && enabled(".st-mic").length === 0) await press(slots[0]);
    else if (choices.length > 0 && !next) {
      const fresh = choices.find((node) => !tried.has(`${at} ${node.getAttribute("aria-label")}`)) ?? choices[0];
      tried.add(`${at} ${fresh.getAttribute("aria-label")}`);
      await press(fresh);
    } else if (enabled(".st-mic").length > 0) await press(enabled(".st-mic")[0]);
    else if (next?.textContent?.includes("Hide again")) await press(button("Go on"));
    else if (next) await press(next);
    else await press(enabled(".st-text")[0]);
  }
  throw new Error("The story never reached its line for tonight");
}

describe("the story player", () => {
  test("opens on a cover and waits for a tap before making a sound", async () => {
    const { lesson } = await open("one-word", "cantonese");
    expect(text()).toContain(lesson.title);
    expect(text()).not.toMatch(/level 1|score|\bA1\b/i);
    expect(document.body.querySelector(".st-scene svg.st-picture")).not.toBeNull();
    expect(spoken).toEqual([]);
    await press(button("Play"));
    expect(spoken).toEqual(["唔該！"]);
  });

  test("asks for a picture answer before it explains anything", async () => {
    await open("one-word", "cantonese");
    await press(button("Play"));
    expect(text()).toContain("唔該！");
    expect(text()).toContain("m4 goi1");
    expect(text()).toContain("What does he want?");
    expect(text()).not.toContain("Hold it!");
    expect(all(".st-choice svg.st-picture")).toHaveLength(3);
    expect(button("Next")).toBeUndefined();

    await press(button("Stop the bus"));
    expect(button("Stop the bus")?.disabled).toBe(true);
    expect(button("Next")).toBeUndefined();
    expect(text()).not.toContain("Hold it!");

    await press(button("Hold the door"));
    expect(text()).toContain("Hold it! Thanks!");
    expect(text()).not.toMatch(/correct|wrong|points|%/i);
    expect(button("Next")).toBeDefined();
  });

  test("says a line again when it is tapped", async () => {
    await open("one-word", "cantonese");
    await press(button("Play"));
    spoken.length = 0;
    await press(button("Play 唔該！, m4 goi1"));
    expect(spoken).toEqual(["唔該！"]);
  });

  test("a wrong answer with a consequence shows it, then lets the learner pick again", async () => {
    await open("captain-obvious", "mandarin");
    await press(button("Play"));
    for (let screens = 0; screens < 60 && !text().includes("What do you answer?"); screens++) {
      const [next] = all<HTMLButtonElement>(".st-stage .st-next");
      const choice = all<HTMLButtonElement>(".st-stage .st-choice").find((node) => !node.disabled);
      await press(next ?? choice ?? all<HTMLButtonElement>(".st-stage .st-mic, .st-stage .st-text")[0]);
    }
    await press(button("Explain the sofa"));
    expect(text()).toContain("Too much.");
    expect(button("Next")).toBeUndefined();
    await press(button("Yep"));
    expect(text()).toContain("對啊。");
    expect(button("Next")).toBeDefined();
  });

  test.each(lessons.flatMap((lesson) => lesson.lanes.map((lane) => [lesson.title, lane, lesson.id] as const)))(
    "%s (%s) plays to the end with no microphone",
    async (_, lane, id) => {
      const { story, onFinish, onClose } = await open(id, lane);
      const screens = await playThrough();
      expect(screens).toBeGreaterThan(story.beats.length);
      expect(onFinish).toHaveBeenCalledTimes(1);
      expect(text()).toContain("Tonight");
      for (const line of story.tonight.lines) expect(text()).toContain(line.text);
      expect(text()).toContain(story.tonight.ask);
      expect(spoken.length).toBeGreaterThan(5);
      await press(button("Done"));
      expect(onClose).toHaveBeenCalled();
    },
  );

  test("never says it heard a learner who has no microphone", async () => {
    await open("waiter", "mandarin");
    await press(button("Play"));
    await press(button("Next"));
    expect(text()).toContain("Order dumplings.");
    await press(button("Say it"));
    expect(text()).toContain("No microphone. Say it out loud.");
    expect(text()).toContain("Then tap what you said.");
    expect(button("Not now")).toBeDefined();
    await press(button("A pillow"));
    expect(text()).toContain("好的，這是您的枕頭。");
    expect(spoken.at(-1)).toBe("好的，這是您的枕頭。");
    expect(text()).not.toMatch(/heard|your tune/i);
  });

  test("the shop shelf holds only what the learner left with", async () => {
    const { onShelf } = await open("two-words", "mandarin");
    await playThrough();
    const kept = onShelf.mock.calls.at(-1)?.[0] as string[];
    expect(kept.length).toBeGreaterThan(0);
    expect(new Set(kept).size).toBe(kept.length);
    expect(kept.some((id) => id === "icecream" || id === "melted")).toBe(true);
  });

  test("the waiter's shelf keeps what was collected on an earlier visit", async () => {
    await open("waiter", "mandarin", { shelf: ["pillow", "sugar"] });
    await press(button("Play"));
    for (let screens = 0; screens < 40 && stage()?.dataset.step !== "collect"; screens++) {
      const [next] = all<HTMLButtonElement>(".st-stage .st-next");
      const choice = all<HTMLButtonElement>(".st-stage .st-choice").find((node) => !node.disabled);
      await press(next ?? choice ?? all<HTMLButtonElement>(".st-stage .st-mic, .st-stage .st-text")[0]);
    }
    expect(button("A pillow, on the shelf")).toBeDefined();
    expect(button("Sugar, on the shelf")).toBeDefined();
    expect(button("Enough")).toBeDefined();
  });
});

const dayOf = () => calendarDay(new Date());

/** Home without the rest of Home. */
function Stories({ lane, kids, start, onSend }: { lane: StoryLane; kids: boolean; start: UserPrefs; onSend: (patch: UserPrefsPatch) => void }) {
  const [prefs, setPrefs] = useState(start);
  const [progress, save] = useStoryProgress(null, prefs, async (patch) => {
    onSend(patch);
    setPrefs((now) => ({ ...now, journey_marks: patch.journey_marks ?? now.journey_marks }));
  });
  const [playing, play] = useState<string | null>(null);
  const learner = { lane, kids, missions: 1 };
  return (
    <>
      <StoryDoor lane={lane} door={doorOf(learner, progress, dayOf())} progress={progress} onSave={save} onPlay={play} onReply={() => {}} />
      <StoryChapter lane={lane} kids={kids} companion="shiba" progress={progress} next={nextStory(learner, progress)} onPlay={play} />
      {playing && (
        <StoryStage
          storyId={playing}
          lane={lane}
          prefs={prefs}
          shelf={[]}
          onShelf={() => {}}
          onFinish={() => save(storyKey({ id: playing }, lane), { done: dayOf(), reply: undefined, replyOn: undefined, waits: undefined })}
          onClose={() => play(null)}
        />
      )}
    </>
  );
}

describe("stories on Home", () => {
  const onSend = vi.fn();
  const home = async (lane: StoryLane = "cantonese", kids = false, prefs: Partial<UserPrefs> = {}) => {
    onSend.mockClear();
    await act(async () => {
      root.render(<Stories lane={lane} kids={kids} start={{ ...defaultUserPrefs, onboarding_completed: true, ...prefs }} onSend={onSend} />);
    });
  };
  const door = () => container.querySelector<HTMLElement>(".st-door");

  test("a new learner meets the first story, and the chapter lists the rest under a level name", async () => {
    await home();
    expect(door()?.dataset.kind).toBe("play");
    expect(door()?.textContent).toContain("The Man With One Word");
    const chapter = container.querySelector(".st-chapter");
    expect(chapter?.textContent).toContain("They Answer You");
    expect(chapter?.querySelectorAll(".st-card")).toHaveLength(3);
    expect(container.textContent).not.toMatch(/level 1|\bband\b|score/i);
  });

  test("Mandarin has its own stories, with the waiter one level on", async () => {
    await home("mandarin");
    const chapter = container.querySelector(".st-chapter");
    expect(chapter?.querySelectorAll(".st-card")).toHaveLength(4);
    expect(chapter?.textContent).toContain("They Feed You");
    expect(chapter?.textContent).toContain("The Waiter Who Hears Exactly What You Say");
  });

  test("a child is offered the child's story first", async () => {
    await home("cantonese", true);
    expect(door()?.textContent).toContain("The Phone Is Hiding");
  });

  test("playing a story to the end leaves its line on Home for tonight", async () => {
    await home();
    await press(button("Play"));
    expect(stage()).not.toBeNull();
    await playThrough();
    expect(loadStory(null)["cantonese-one-word"]?.done).toBe(dayOf());
    await press(button("Done"));
    expect(stage()).toBeNull();
    expect(door()?.dataset.kind).toBe("tonight");
    expect(door()?.textContent).toContain("唔該。");
    expect(button("The Man With One Word, played")).toBeDefined();
    expect(button(/Next story: Captain Obvious/)).toBeDefined();
  });

  test("the next day opens with picture answers to: what did they say back?", async () => {
    saveLesson(null, "cantonese-one-word", { done: "2026-01-05" });
    await home();
    expect(door()?.dataset.kind).toBe("reply");
    expect(door()?.textContent).toContain("What did they say back?");
    expect(door()?.textContent).toContain("唔該。");
    expect(door()?.querySelectorAll(".st-choice svg.st-picture")).toHaveLength(4);

    await press(button("They answered"));
    expect(door()?.textContent).toContain("唔使。");
    expect(loadStory(null)["cantonese-one-word"]).toMatchObject({ reply: "said", replyOn: dayOf() });
    await press(button("OK"));
    expect(door()?.dataset.kind).toBe("play");
    expect(door()?.textContent).toContain("Captain Obvious Says Hello");
  });

  test("'Not yet' keeps the line up and is remembered", async () => {
    saveLesson(null, "cantonese-one-word", { done: "2026-01-05" });
    await home();
    await press(button("Not yet"));
    expect(door()?.textContent).toContain("唔該。");
    expect(loadStory(null)["cantonese-one-word"]).toMatchObject({ reply: "later", waits: 1 });
  });

  test("a finished story follows the learner to another device, and the road's marks stay", async () => {
    saveLesson(null, "cantonese-one-word", { done: "2026-01-05" });
    await home("cantonese", false, { journey_marks: { "cantonese-let-it-go": "known", "story-cantonese-captain-obvious-20260106": "known" } });
    expect(onSend).toHaveBeenCalledExactlyOnceWith({
      journey_marks: { "cantonese-let-it-go": "known", "story-cantonese-captain-obvious-20260106": "known", "story-cantonese-one-word-20260105": "known" },
    });
    expect(button("Captain Obvious Says Hello, played")).toBeDefined();
    await press(button("They answered") ?? button("They said yep"));
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(Object.keys(onSend.mock.calls[1][0].journey_marks)).toHaveLength(3);
  });

  test("nothing is sent before the learner's own preferences are here", async () => {
    saveLesson(null, "cantonese-one-word", { done: "2026-01-05" });
    await home("cantonese", false, { onboarding_completed: false });
    await press(button("They answered"));
    expect(onSend).not.toHaveBeenCalled();
    expect(loadStory(null)["cantonese-one-word"]?.reply).toBe("said");
  });

  test("a story can be opened from the chapter at any time", async () => {
    await home();
    await press(button("Captain Obvious Says Hello"));
    expect(text()).toContain("Captain Obvious Says Hello");
    expect(button("Play")).toBeDefined();
  });
});
