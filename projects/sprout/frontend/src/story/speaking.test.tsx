import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { tones } from "../tone/palette";
import { BeatView } from "./beats";
import { lessons } from "./lessons";
import { PlayProvider } from "./parts";
import type { Beat, StoryLane } from "./types";
import type { Ear, Heard } from "./useEar";
import { useVoice } from "./voice";

const spoken = vi.hoisted(() => [] as string[]);
vi.mock("../speech", () => ({
  playPhraseAudio: vi.fn(async (_url: string | undefined, text: string) => void spoken.push(text)),
  stopSpeaking: vi.fn(),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const RATE = 16_000;

function voice(hzAt: (share: number) => number, ms: number): Float32Array {
  const out = new Float32Array(Math.round((ms * RATE) / 1000));
  let phase = 0;
  for (let i = 0; i < out.length; i++) {
    phase += (2 * Math.PI * hzAt(i / out.length)) / RATE;
    const edge = Math.min(1, i / (0.01 * RATE), (out.length - i) / (0.01 * RATE));
    for (let h = 1; h <= 6; h++) out[i] += (edge * 0.12 * Math.sin(h * phase)) / h;
  }
  return out;
}

function sing(lane: StoryLane, spoken: readonly number[]): Float32Array {
  const parts: number[] = Array.from({ length: RATE / 10 }, () => 0);
  for (const tone of spoken) {
    const chao = tones[lane][tone - 1].chao;
    const st = (share: number) => {
      const at = share * (chao.length - 1);
      const low = Math.min(chao.length - 1, Math.floor(at));
      return (chao[low] + ((chao[low + 1] ?? chao[low]) - chao[low]) * (at - low) - 3) * 2;
    };
    parts.push(...voice((share) => 180 * 2 ** (st(share) / 12), 250), ...Array.from({ length: RATE / 20 }, () => 0));
  }
  return Float32Array.from(parts);
}

/** What the microphone will hear next. The real one is covered by Sprout's own speech tests. */
let hears: Heard[] = [];
const ear: Ear = {
  listening: false,
  opening: false,
  blocked: false,
  online: false,
  listen: async () => hears.shift() ?? { kind: "silent" },
  stop: () => {},
};
const heard = (pcm: Float32Array, peak = 0.6): Heard => ({ kind: "heard", pcm, peak, before: null });

function Harness({ beat, lane, onNext, onKeep }: { beat: Beat; lane: StoryLane; onNext: () => void; onKeep: (id: string) => void }) {
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
  const started = useRef<string | null>(null);
  const speech = useVoice(lane);
  const keep = (id: string) => {
    setKept(new Set(kept).add(id));
    onKeep(id);
  };
  return (
    <PlayProvider value={{ lane, prefs: defaultUserPrefs, voice: speech, ear, kept, keep, started }}>
      <div className="st-stage">
        <BeatView beat={beat} onNext={onNext} />
      </div>
    </PlayProvider>
  );
}

let container: HTMLDivElement;
let root: Root;
const onNext = vi.fn();
const onKeep = vi.fn();

beforeEach(() => {
  spoken.length = 0;
  hears = [];
  ear.opening = false;
  ear.listen = async () => hears.shift() ?? { kind: "silent" };
  onNext.mockClear();
  onKeep.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const text = () => container.textContent ?? "";
const scene = () => container.querySelector<HTMLElement>(".st-scene")?.dataset.picture;
const button = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => (node.getAttribute("aria-label") ?? node.textContent?.trim()) === name,
  );

async function press(name: string) {
  const target = button(name);
  expect(target, `the ${name} button`).toBeDefined();
  await act(async () => {
    target?.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

async function show(lessonId: string, lane: StoryLane, beatId: string) {
  const beat = lessons.find((lesson) => lesson.id === lessonId)!.story(lane).beats.find((entry) => entry.id === beatId)!;
  await act(async () => {
    root.render(<Harness beat={beat} lane={lane} onNext={onNext} onKeep={onKeep} />);
  });
}

describe("the waiter brings what the tune said", () => {
  test("dumplings said as dumplings are dumplings", async () => {
    await show("waiter", "mandarin", "first");
    hears = [heard(sing("mandarin", [3, 4, 2, 3]))];
    await press("Say it");
    expect(scene()).toBe("w-dumplings");
    expect(onKeep).toHaveBeenCalledWith("dumplings");
    expect(button("Again")).toBeUndefined();
    await press("Next");
    expect(onNext).toHaveBeenCalled();
  });

  test("dumplings said with two falling tones are a pillow, and he says so", async () => {
    await show("waiter", "mandarin", "first");
    hears = [heard(sing("mandarin", [3, 4, 4, 4]))];
    await press("Say it");
    expect(scene()).toBe("w-pillow");
    expect(text()).toContain("好的，這是您的枕頭。");
    expect(spoken.at(-1)).toBe("好的，這是您的枕頭。");
    expect(onKeep).toHaveBeenCalledWith("pillow");
    expect(text()).not.toMatch(/wrong|score|%/i);
    expect(button("Again")).toBeDefined();
    expect(button("Go on")).toBeDefined();
  });

  test("silence brings nothing and never traps", async () => {
    await show("waiter", "mandarin", "first");
    hears = [{ kind: "silent" }];
    await press("Say it");
    expect(text()).toContain("Nothing heard.");
    expect(text()).toContain("Or tap what you said.");
    expect(onKeep).not.toHaveBeenCalled();
    expect(button("Say it again")).toBeDefined();
    await press("Not now");
    expect(onNext).toHaveBeenCalled();
  });

  test("a mumble is not guessed at: the learner may say it again or say which it was", async () => {
    await show("waiter", "mandarin", "soup");
    const halfRise = (share: number) => (share < 0.66 ? 0 : ((share - 0.66) / 0.34) * 2.8);
    hears = [heard(voice((share) => 180 * 2 ** (halfRise(share) / 12), 900))];
    await press("Say it");
    expect(text()).toContain("He did not catch that.");
    expect(scene()).toBe("w-what");
    expect(text()).toContain("Or tap what you said.");
    await press("Sugar");
    expect(scene()).toBe("w-sugar");
    expect(text()).toContain("這是您的糖。");
  });
});

describe("a speaking turn has consequences", () => {
  test("a quiet shout lets the minibus drive past, and a loud one stops it", async () => {
    await show("one-word", "cantonese", "say-bus");
    expect(scene()).toBe("m-bus-coming");
    hears = [heard(sing("cantonese", [4, 6, 5, 6, 4, 1]), 0.1), heard(sing("cantonese", [4, 6, 5, 6, 4, 1]), 0.8)];
    await press("Shout it");
    expect(scene()).toBe("m-bus-past");
    expect(text()).toContain("Too quiet. It drove past.");
    expect(button("Go on")).toBeDefined();
    await press("Again");
    await press("Shout it");
    expect(scene()).toBe("m-bus-stops");
    await press("Next");
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  test("a shout is never called too quiet twice", async () => {
    await show("one-word", "cantonese", "say-bus");
    hears = [heard(sing("cantonese", [4, 6, 5, 6, 4, 1]), 0.1), heard(sing("cantonese", [4, 6, 5, 6, 4, 1]), 0.1)];
    await press("Shout it");
    await press("Again");
    await press("Shout it");
    expect(scene()).toBe("m-bus-stops");
  });

  test("a voice nobody could make out is asked once more, and then the story goes on", async () => {
    await show("one-word", "cantonese", "say-lift");
    let seed = 7;
    const breath = Float32Array.from({ length: RATE }, () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return (seed / 1_073_741_824 - 1) * 0.1;
    });
    hears = [heard(breath), heard(breath)];
    await press("Say it");
    expect(text()).toContain("Say it once more.");
    expect(text()).not.toContain("Nothing heard.");
    expect(scene()).not.toBe("m-lift-shut");
    await press("Again");
    await press("Say it");
    expect(scene()).toBe("m-lift-open");
    expect(text()).not.toContain("marked part");
  });

  test("the neighbour answers a sinking ending and is puzzled by a rising one", async () => {
    await show("captain-obvious", "cantonese", "say-suit");
    hears = [heard(sing("cantonese", [1, 1, 2])), heard(sing("cantonese", [1, 1, 4]))];
    await press("Say it");
    expect(scene()).toBe("n-suit-puzzled");
    expect(text()).toContain("It went up at the end.");
    await press("Again");
    await press("Say it");
    expect(scene()).toBe("n-suit-yep");
    expect(text()).toContain("係啊。");
  });

  test("silence shuts the lift doors, and 'Not now' still moves on", async () => {
    await show("one-word", "cantonese", "say-lift");
    hears = [{ kind: "silent" }];
    await press("Say it");
    expect(scene()).toBe("m-lift-shut");
    expect(text()).toContain("The doors shut.");
    await press("Go on");
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  test("what you say at the till decides what you leave with", async () => {
    await show("two-words", "mandarin", "heat");
    expect(spoken).toContain("要加熱嗎？");
    await press("Hot lunch: 要，謝謝。");
    hears = [heard(sing("mandarin", [4, 4, 4]))];
    await press("Say it");
    expect(scene()).toBe("s-got-hot");
    expect(onKeep).toHaveBeenCalledWith("hot-lunch");
  });

  test("a microphone that never opens does not hold the story up", async () => {
    vi.useFakeTimers();
    try {
      await show("one-word", "cantonese", "say-lift");
      ear.opening = true;
      ear.listen = () => new Promise<Heard>(() => {});
      await act(async () => {
        button("Say it")?.click();
        await Promise.resolve();
      });
      expect(button("Allow the microphone")).toBeDefined();
      expect(button("Not now")).toBeDefined();
      expect(text()).not.toContain("Listening");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_500);
      });
      expect(text()).toContain("The microphone is slow to open. Say it out loud.");
      await act(async () => {
        button("I said it")?.click();
        await Promise.resolve();
      });
      expect(scene()).toBe("m-lift-open");
      expect(text()).not.toContain("Listen to the marked part again.");
    } finally {
      vi.useRealTimers();
    }
  });

  test("the ice cream trap shows no pictures to give it away", async () => {
    await show("two-words", "mandarin", "trap");
    expect(container.querySelectorAll(".st-choice svg")).toHaveLength(0);
    await press("要，謝謝。");
    hears = [heard(sing("mandarin", [4, 4, 4]))];
    await press("Say it");
    expect(scene()).toBe("s-melted");
    expect(onKeep).toHaveBeenCalledWith("melted");
  });
});
