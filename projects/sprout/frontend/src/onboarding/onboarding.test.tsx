import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { UserPrefsPatch } from "../../../src/contracts/words.ts";
import { LevelSetInput } from "../../../src/schemas";
import { calibrate, earBandOf, readBandOf, voiceRefOf, type Answers } from "./calibrate";
import { OnboardingModal } from "./OnboardingModal";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const base: Answers = {
  lane: "cantonese", preset: "adult", read: null, readingMode: null, ear: null, comfort: null, voice: null, avatar: "shiba",
};

describe("calibration", () => {
  test("maps the answers onto the four axes and the reading mode", () => {
    const voice = voiceRefOf(Array.from({ length: 21 }, (_, i) => 180 + i));
    expect(voice).toEqual({ medianHz: 190, p10Hz: 182, p90Hz: 198 });
    const { levels, prefs } = calibrate(
      { ...base, read: [true, true, false, false], ear: { slow: true, natural: false }, comfort: 3, voice },
      {},
    );
    expect(levels.map((level) => LevelSetInput.parse(level))).toEqual([
      { lane: "cantonese", ear_band: 2, tone_score: 60, read_band: 2, speak_band: 3, summary: "Onboarding: Adult" },
    ]);
    expect(UserPrefsPatch.parse(prefs)).toEqual({
      audience_preset: "adult", reading_mode: "both",
      voice_ref: voice, onboarding_completed: true, avatar_id: "shiba",
    });
    expect([
      readBandOf([false, false, false, false]),
      readBandOf([true, false, false, false]),
      readBandOf([true, true, false, false]),
      readBandOf([true, true, true, false]),
      readBandOf([true, true, true, true]),
    ]).toEqual([1, 1, 2, 3, 4]);
    expect(earBandOf({ slow: true, natural: true })).toBe(4);
    expect(voiceRefOf([200, 200])).toBeNull();
  });

  test("skipped parts keep what was measured before and write no reading mode or voice", () => {
    const before = { lane: "mandarin" as const, ear_band: 4, tone_score: 80, read_band: 3, speak_band: 3, summary: "", updated_at: "" };
    const { levels, prefs } = calibrate({ ...base, lane: "both" }, { mandarin: before });
    expect(levels).toMatchObject([
      { lane: "cantonese", ear_band: 1, tone_score: 0, read_band: 1, speak_band: 1 },
      { lane: "mandarin", ear_band: 4, tone_score: 80, read_band: 3, speak_band: 3 },
    ]);
    expect(prefs).not.toHaveProperty("reading_mode");
    expect(prefs).not.toHaveProperty("voice_ref");
  });
});

describe("onboarding flow", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      String(input) === "/api/sprout/state" ? Response.json({ level_profiles: {} }) : Response.json({ items: [] }),
    ));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const click = (name: string) =>
    act(async () => {
      const button = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
      expect(button, name).toBeTruthy();
      button?.click();
    });

  const choose = (name: string) =>
    act(async () => {
      const row = [...document.querySelectorAll<HTMLElement>(".ob-choice")].find((b) => b.querySelector("strong")?.textContent === name);
      expect(row, name).toBeTruthy();
      row?.click();
    });

  const handlers = () => ({
    onPrefsChange: vi.fn(async () => {}),
    onLaneChange: vi.fn(async () => {}),
    onSaveLevelSet: vi.fn(async () => {}),
    onClose: vi.fn(),
  });

  test("a full run saves the level profile and reading mode once", async () => {
    const calls = handlers();
    await act(async () => root.render(<OnboardingModal open lane="cantonese" prefs={defaultUserPrefs} {...calls} />));
    await act(async () => document.querySelector('[aria-label="frog"]')?.closest("label")?.click());
    await click("Let's go");
    expect(document.querySelector(".scene")?.getAttribute("data-lane")).toBe("cantonese");
    await choose("Mandarin");
    expect(document.querySelector(".scene")?.getAttribute("data-lane")).toBe("mandarin");
    expect([...document.querySelectorAll(".ob-choice strong")].map((name) => name.textContent)).toEqual(["Adult", "Kid"]);
    await choose("Kid");
    await click("None yet");
    await click("Skip sound check");
    await click("Skip voice check");
    await click("Save and start");

    expect(calls.onLaneChange).toHaveBeenCalledWith("mandarin");
    expect(calls.onSaveLevelSet).toHaveBeenCalledExactlyOnceWith({
      lane: "mandarin", ear_band: 1, tone_score: 0, read_band: 1, speak_band: 1, summary: "Onboarding: Kid",
    });
    expect(calls.onPrefsChange).toHaveBeenCalledExactlyOnceWith({
      audience_preset: "kids", strictness: "gentle", reading_mode: "reading",
      onboarding_completed: true, avatar_id: "frog",
    });
    expect(calls.onClose).toHaveBeenCalled();
  });

  test("every check can be skipped individually", async () => {
    const calls = handlers();
    await act(async () => root.render(<OnboardingModal open lane="cantonese" prefs={defaultUserPrefs} {...calls} />));
    await click("Let's go");
    await choose("Cantonese");
    await choose("Adult");
    await click("Skip reading check");
    await click("Skip sound check");
    await click("Skip voice check");
    await click("Save and start");

    expect(calls.onPrefsChange).toHaveBeenCalledExactlyOnceWith({
      audience_preset: "adult",
      onboarding_completed: true,
      avatar_id: "red-panda",
    });
  });

  test("Back keeps reading, ear and language answers intact", async () => {
    await act(async () => root.render(<OnboardingModal open lane="cantonese" prefs={defaultUserPrefs} {...handlers()} />));
    await click("Let's go");
    await choose("Mandarin");
    await choose("Adult");
    await click("你");
    await click("吃飯");
    await click("Next");
    await click("Have you eaten yet?");
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Back"]')?.click());
    expect(document.querySelector('.ob-chip[aria-pressed="true"]')?.textContent?.trim()).toBe("Have you eaten yet?");
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Back"]')?.click());
    const readPicked = [...document.querySelectorAll('.ob-read-card[aria-pressed="true"]')].map((el) => el.textContent?.trim());
    expect(readPicked).toEqual(["你", "吃飯"]);
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Back"]')?.click());
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Back"]')?.click());
    const picked = [...document.querySelectorAll('.ob-choice[aria-pressed="true"] strong')].map((name) => name.textContent);
    expect(picked).toEqual(["Mandarin"]);
    await choose("Mandarin");
    await choose("Adult");
    const stillPicked = [...document.querySelectorAll('.ob-read-card[aria-pressed="true"]')].map((el) => el.textContent?.trim());
    expect(stillPicked).toEqual(["你", "吃飯"]);
  });

  test("advancing steps moves focus to the new step heading", async () => {
    await act(async () => root.render(<OnboardingModal open lane="cantonese" prefs={defaultUserPrefs} {...handlers()} />));
    await click("Let's go");
    expect(document.activeElement?.textContent).toBe("Pick a language");
    await choose("Cantonese");
    expect(document.activeElement?.textContent).toBe("Adult or kid?");
  });

  test("leaving the voice step stops the microphone", async () => {
    const stop = vi.fn();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } });
    vi.stubGlobal("AudioContext", class {
      sampleRate = 48_000;
      state = "running";
      resume = async () => {};
      close = async () => {};
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData() {} });
      createMediaStreamSource = () => ({ connect() {} });
    });
    await act(async () => root.render(<OnboardingModal open lane="cantonese" prefs={defaultUserPrefs} {...handlers()} />));
    await click("Let's go");
    await choose("Cantonese");
    await choose("Kid");
    await click("Skip reading check");
    await click("Skip sound check");
    await act(async () => document.querySelector<HTMLElement>(".ob-play")?.click());
    expect(document.querySelector(".ob-play")?.textContent).toContain("Listening");
    expect(stop).not.toHaveBeenCalled();
    await click("Skip voice check");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
    expect(stop).toHaveBeenCalledOnce();
  });

  test("Skip only marks onboarding as seen", async () => {
    const calls = handlers();
    await act(async () => root.render(<OnboardingModal open lane="cantonese" prefs={defaultUserPrefs} {...calls} />));
    await click("Skip");
    expect(calls.onPrefsChange).toHaveBeenCalledExactlyOnceWith({ onboarding_completed: true });
    expect(calls.onSaveLevelSet).not.toHaveBeenCalled();
    expect(calls.onClose).toHaveBeenCalled();
  });
});
