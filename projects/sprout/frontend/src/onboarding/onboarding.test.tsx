import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { CheckInput, type LaneLevels } from "../../../src/contracts/levels.ts";
import { UserPrefsPatch } from "../../../src/contracts/words.ts";
import { lineState } from "../../../src/levels/start.ts";
import type { StarterLanguage } from "../languages";
import { trackF0 } from "../pitch";
import { earQuestions, items, messageQuestions, signQuestions } from "./items";
import type { Heard, HearOptions } from "./listener";
import { OnboardingModal } from "./OnboardingModal";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mic = vi.hoisted(() => ({ open: vi.fn(), hear: vi.fn(), close: vi.fn(), syllables: 0, copied: "yes" }));
/** With nothing recorded, the device voice says every line, and the tests can read what it said. */
vi.mock("../spokenLines.json", () => ({ default: {} }));
vi.mock("./listener", () => ({ openListener: mic.open }));
vi.mock("./hear", async (original) => ({
  ...(await original<typeof import("./hear")>()),
  countSyllables: () => mic.syllables,
  copiedPair: () => mic.copied,
}));

const spoken: { text: string; lang: string; pitch: number }[] = [];
let voices: { lang: string; name: string }[] = [];
class Utterance {
  lang = "";
  rate = 1;
  pitch = 1;
  voice = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}

let container: HTMLDivElement;
let root: Root;
const spies = () => ({
  onPrefsChange: vi.fn(async (_: UserPrefsPatch) => {}),
  onLaneChange: vi.fn(async (_: StarterLanguage) => {}),
  onSaveCheck: vi.fn(async (input: CheckInput) => saved(input)),
  onClose: vi.fn(() => {}),
  onStart: vi.fn(() => {}),
});
let calls: ReturnType<typeof spies>;

const heard = (started: boolean): Heard => ({ started, pcm: new Float32Array(16_000), sampleRate: 16_000 });
const saved = (input: CheckInput): LaneLevels => ({
  lines: { ear: lineState(input.lines.ear), mouth: lineState(input.lines.mouth), tune: lineState(input.lines.tune), eyes: lineState(input.lines.eyes) },
  check: { player: input.player, background: input.background, speaks_other: input.speaks_other, day: input.day },
});

beforeEach(async () => {
  vi.useFakeTimers();
  spoken.length = 0;
  voices = [{ lang: "zh-HK", name: "a" }, { lang: "zh-TW", name: "b" }, { lang: "en-US", name: "c" }];
  mic.syllables = 0;
  mic.copied = "yes";
  mic.close.mockReset();
  mic.hear.mockReset().mockImplementation(async (_: HearOptions) => heard(false));
  mic.open.mockReset().mockResolvedValue({ hear: mic.hear, close: mic.close });
  if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
  vi.stubGlobal("speechSynthesis", {
    getVoices: () => voices,
    cancel: () => {},
    speak: (utterance: Utterance) => {
      spoken.push({ text: utterance.text, lang: utterance.lang, pitch: utterance.pitch });
      setTimeout(() => utterance.onend?.(), 100);
    },
  });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  calls = spies();
  await act(async () => root.render(<OnboardingModal open lane="cantonese" prefs={defaultUserPrefs} {...calls} />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>(".lc-sheet button")];
const nameOf = (button: HTMLElement) => button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "";
const screen = () => document.querySelector(".lc-ask")?.textContent ?? "";

/** Waits for the voice, then taps. */
async function tap(name: string) {
  for (let i = 0; i < 80; i++) {
    const button = buttons().find((entry) => nameOf(entry).startsWith(name) && !entry.disabled);
    if (button) {
      await act(async () => button.click());
      return pass(350);
    }
    await pass(100);
  }
  throw new Error(`No "${name}" on: ${screen()} [${buttons().map(nameOf).join(" | ")}]`);
}

async function until(text: string) {
  for (let i = 0; i < 80 && !document.querySelector(".lc")?.textContent?.includes(text); i++) await pass(100);
  expect(document.querySelector(".lc")?.textContent).toContain(text);
}

/** Taps the picture of the last word heard, or its partner. */
async function hearTune(...rights: boolean[]) {
  for (const [i, right] of rights.entries()) {
    await until(i % 2 === 0 ? "Which one?" : "And this one?");
    await pass(300);
    const last = spoken.filter(({ lang }) => lang.startsWith("zh")).at(-1)!.text;
    const pair = Object.values(items).flatMap(({ tune }) => tune).find(({ first, second }) => [first, second].some((word) => (word.sounds ?? word.line.text) === last))!;
    const [mine, other] = (pair.first.sounds ?? pair.first.line.text) === last ? [pair.first, pair.second] : [pair.second, pair.first];
    await tap(right ? mine.name : other.name);
  }
}

const result = () => CheckInput.parse(calls.onSaveCheck.mock.calls[0][0]);
const lineOf = (line: keyof CheckInput["lines"]) => { const { level, source, note } = result().lines[line]; return [level, source, note]; };
const rightEar = (at: number) => earQuestions[at - 1].choices[0].label;

async function begin(who: string, lane: string, background: string) {
  await tap(who);
  await tap(lane);
  await tap(background);
}

describe("the four people", () => {
  test("a total beginner is done quickly, is never asked to read, and nothing they told us is called measured", async () => {
    await begin("A grown-up", "Cantonese", "No");
    await tap("Not sure");
    await tap("Yes");
    await hearTune(false, true);
    await tap("Skip this. I don't read Chinese");
    await until("Starting Out");
    expect(lineOf("ear")).toEqual([0, "measured", ""]);
    expect(lineOf("mouth")).toEqual([0, "measured", ""]);
    expect(lineOf("tune")[0]).toBe(0);
    expect(lineOf("eyes")).toEqual([0, "told", "skipped"]);
    expect(UserPrefsPatch.parse(calls.onPrefsChange.mock.calls[0][0])).toEqual({ audience_preset: "adult", onboarding_completed: true, reading_mode: "reading" });
    expect(mic.close).toHaveBeenCalled();
    expect(calls.onStart).not.toHaveBeenCalled();
    await tap("Start here");
    expect(calls.onClose).toHaveBeenCalledOnce();
    expect(calls.onStart).toHaveBeenCalledOnce();
  });

  test("someone who heard it at home starts at the third clip and gets Answer Back", async () => {
    await begin("A grown-up", "Cantonese", "Yes, a lot");
    expect(screen()).toBe("What happens tomorrow?");
    await tap(rightEar(3));
    await tap(rightEar(4));
    await tap("Not sure");
    mic.hear.mockResolvedValue(heard(true));
    mic.syllables = 2;
    await tap("Yes");
    await until("What did you say?");
    await tap("I said some of it");
    await tap("I said that, or something as good");
    await hearTune(true, true, true, true, false, false);
    expect(mic.close).not.toHaveBeenCalled();
    await until("Can you read any Chinese?");
    expect(mic.close).toHaveBeenCalled();
    await tap("Skip this. I don't read Chinese");
    await until("They Answer You");
    expect([lineOf("ear")[0], lineOf("mouth")[0], lineOf("tune")[0]]).toEqual([4, 1, 2]);
    expect(result().lines.tune.note).toBe("");
    expect(document.querySelector(".lc")?.textContent).toContain("Your answers just need waking up.");
  });

  test("a Cantonese speaker new to Mandarin reads their way up, and keeps the readings of the new sounds", async () => {
    await tap("A grown-up");
    await tap("Mandarin");
    await act(async () => document.querySelector<HTMLInputElement>(".lc-tick input")?.click());
    await tap("No");
    await tap("Not sure");
    await tap("Not now");
    await hearTune(false, false);
    await tap("Yes, a bit");
    for (const [at] of signQuestions.entries()) await tap(items.mandarin.signs[at][0].text);
    await tap(messageQuestions[0].choices[0].label);
    await tap("Not sure");
    await until("Start here");
    expect(result()).toMatchObject({ lane: "mandarin", speaks_other: true });
    expect(lineOf("eyes")).toEqual([4, "measured", ""]);
    expect(lineOf("mouth")).toEqual([0, "unknown", "no_microphone"]);
    expect(calls.onLaneChange).toHaveBeenCalledWith("mandarin");
    expect(calls.onPrefsChange.mock.calls[0][0]).toMatchObject({ reading_mode: "both" });
  });

  test("a child plays with a grown-up: one replay, no microphone, no reading, and the grown-up's word is not measured", async () => {
    await tap("A child with a grown-up");
    await tap("Four or older");
    await tap("Cantonese");
    await tap("Ready");
    await pass(1_500);
    const clip = items.cantonese.ear[0][0].text;
    await tap("Hear it once more");
    expect(spoken.filter(({ text }) => text === clip)).toHaveLength(2);
    expect(buttons().map(nameOf)).not.toContain("Hear it once more");
    await tap(rightEar(1));
    await tap("Not sure");
    await tap("They have it");
    await tap("They said thank you");
    await hearTune(true, true, true, true);
    await until("They Answer You");
    expect(mic.open).not.toHaveBeenCalled();
    expect(lineOf("ear")).toEqual([1, "measured", ""]);
    expect(lineOf("mouth")).toEqual([1, "told", ""]);
    expect(lineOf("tune")).toEqual([2, "measured", "heard_only"]);
    expect(lineOf("eyes")).toEqual([0, "unknown", "skipped"]);
    const patch = calls.onPrefsChange.mock.calls[0][0];
    expect(patch).toMatchObject({ audience_preset: "kids", strictness: "gentle" });
    expect(patch).not.toHaveProperty("reading_mode");
  });
});

describe("when something is missing", () => {
  test("under four, nothing is asked", async () => {
    await tap("A child with a grown-up");
    await tap("Not yet");
    await tap("Cantonese");
    await until("Starting Out");
    for (const line of ["ear", "mouth", "tune", "eyes"] as const) expect(lineOf(line)).toEqual([0, "unknown", "too_young"]);
  });

  test("a refused microphone skips Mouth and the copying, and says so", async () => {
    mic.open.mockRejectedValue(new Error("denied"));
    await begin("A grown-up", "Cantonese", "Yes, a lot");
    await tap(rightEar(3));
    await tap("Not sure");
    await tap("Yes");
    await until("No need to talk now.");
    await hearTune(true, true, true, true, true, true);
    await tap("Skip this");
    await until("Start here");
    expect(lineOf("mouth")).toEqual([1, "unknown", "no_microphone"]);
    expect(lineOf("tune")).toEqual([3, "measured", "heard_only"]);
    expect(document.querySelector(".lc-level")?.textContent).toBe("Starting Out");
  });

  test("a device with no voice for the language skips the listening parts, and says so", async () => {
    voices = [{ lang: "en-US", name: "c" }];
    await tap("A grown-up");
    await tap("Cantonese");
    await pass(2_200);
    await tap("No");
    expect(document.querySelector(".lc-note")?.textContent).toContain("No Cantonese voice on this device.");
    await tap("Not now");
    await tap("Skip this");
    await until("Start here");
    expect(lineOf("ear")).toEqual([0, "unknown", "no_sound"]);
    expect(lineOf("tune")).toEqual([0, "unknown", "no_sound"]);
  });

  test("failing to copy the pair holds Tune at one", async () => {
    mic.copied = "no";
    mic.hear.mockResolvedValue(heard(true));
    await begin("A grown-up", "Cantonese", "No");
    await tap("Not sure");
    await tap("Yes");
    await tap("I said nothing");
    await hearTune(true, true, true, true, false, false);
    await tap("Skip this. I don't");
    await until("Start here");
    expect(lineOf("tune")).toEqual([1, "measured", ""]);
  });

  test("a brave tap does not pass when the phone heard too little", async () => {
    mic.hear.mockResolvedValue(heard(true));
    mic.syllables = 1;
    await begin("A grown-up", "Cantonese", "No");
    await tap("Not sure");
    await tap("Yes");
    await tap("I said that");
    await hearTune(false, false);
    await tap("Skip this");
    await until("Start here");
    expect(lineOf("mouth")).toEqual([0, "measured", ""]);
  });
});

describe("leaving and time", () => {
  test("a skip before anything is asked saves no result", async () => {
    await tap("Skip for now");
    expect(calls.onSaveCheck).not.toHaveBeenCalled();
    expect(calls.onPrefsChange).toHaveBeenCalledExactlyOnceWith({ onboarding_completed: true });
    expect(calls.onClose).toHaveBeenCalledOnce();
    expect(calls.onStart).not.toHaveBeenCalled();
  });

  test("stopping part way keeps the answers so far, and stopping with none keeps nothing", async () => {
    await begin("A grown-up", "Cantonese", "No");
    await tap(rightEar(1));
    await tap("Stop here");
    await until("Start here");
    expect(lineOf("ear")).toEqual([1, "measured", "stopped"]);
    expect(lineOf("mouth")).toEqual([0, "unknown", "stopped"]);

    await act(async () => root.unmount());
    root = createRoot(container);
    calls.onSaveCheck.mockClear();
    await act(async () => root.render(<OnboardingModal open lane="cantonese" prefs={{ ...defaultUserPrefs, onboarding_completed: true }} {...calls} />));
    await begin("A grown-up", "Cantonese", "No");
    await tap("Stop here");
    expect(calls.onSaveCheck).not.toHaveBeenCalled();
    expect(calls.onClose).toHaveBeenCalled();
  });

  test("after ten quiet seconds the question is asked again and the first picture pulses", async () => {
    await begin("A grown-up", "Cantonese", "No");
    await pass(1_500);
    const asked = () => spoken.filter(({ text }) => text === "Which one fits?").length;
    const clips = () => spoken.filter(({ text }) => text === items.cantonese.ear[0][0].text).length;
    expect([asked(), clips()]).toEqual([1, 1]);
    await pass(10_000);
    expect([asked(), clips()]).toEqual([2, 1]);
    expect(document.querySelectorAll("[data-pulse]")).toHaveLength(1);
  });

  test("at four minutes the check ends where it is", async () => {
    await begin("A grown-up", "Cantonese", "No");
    await tap(rightEar(1));
    await pass(241_000);
    await until("Start here");
    expect(lineOf("ear")).toEqual([1, "measured", "timed_out"]);
    expect(lineOf("eyes")).toEqual([0, "unknown", "timed_out"]);
  });

  test("a result that did not save can be sent again", async () => {
    calls.onSaveCheck.mockRejectedValueOnce(new Error("offline"));
    await tap("A child with a grown-up");
    await tap("Not yet");
    await tap("Cantonese");
    await until("This did not save.");
    expect(calls.onPrefsChange).not.toHaveBeenCalled();
    await tap("Try again");
    await until("Start here");
    expect(calls.onSaveCheck).toHaveBeenCalledTimes(2);
  });
});

test("silence has no pitch to learn from", () => {
  expect(trackF0(new Float32Array(16_000), 16_000).st10.every((value) => value === null)).toBe(true);
});
