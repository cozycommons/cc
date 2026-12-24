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
  lane: "cantonese", preset: "heritage", read: null, readingMode: null, ear: null, comfort: null, strictness: null, voice: null, avatar: "shiba",
};

describe("calibration", () => {
  test("maps the answers onto the four axes and the reading mode", () => {
    const voice = voiceRefOf(Array.from({ length: 21 }, (_, i) => 180 + i));
    expect(voice).toEqual({ medianHz: 190, p10Hz: 182, p90Hz: 198 });
    const { levels, prefs } = calibrate(
      { ...base, read: [true, true, true, false, false], ear: { slow: true, natural: false }, comfort: 3, strictness: "strict", voice },
      {},
    );
    expect(levels.map((level) => LevelSetInput.parse(level))).toEqual([
      { lane: "cantonese", ear_band: 2, tone_score: 60, read_band: 2, speak_band: 3, summary: "Onboarding: Heritage / ABC" },
    ]);
    expect(UserPrefsPatch.parse(prefs)).toEqual({
      audience_preset: "heritage", heritage_tolerance: true, strictness: "strict", reading_mode: "both",
      voice_ref: voice, onboarding_completed: true, avatar_id: "shiba",
    });
    expect([readBandOf([false, false, false, false, false]), readBandOf([true, true, true, true, true])]).toEqual([1, 4]);
    expect(earBandOf({ slow: true, natural: true })).toBe(4);
    expect(voiceRefOf([200, 200])).toBeNull();
  });

  test("skipped parts keep what was measured before and write no reading mode or voice", () => {
    const before = { lane: "mandarin" as const, ear_band: 4, tone_score: 80, read_band: 3, speak_band: 3, summary: "", updated_at: "" };
    const { levels, prefs } = calibrate({ ...base, lane: "both", preset: "zero" }, { mandarin: before });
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

  const handlers = () => ({
    onPrefsChange: vi.fn(async () => {}),
    onLaneChange: vi.fn(async () => {}),
    onSaveLevelSet: vi.fn(async () => {}),
    onClose: vi.fn(),
  });

  test("a full run saves the level profile and reading mode once", async () => {
    const calls = handlers();
    await act(async () => root.render(<OnboardingModal open lane="cantonese" prefs={defaultUserPrefs} {...calls} />));
    await click("Kids mode");
    await act(async () => document.querySelector('[aria-label="frog"]')?.closest("label")?.click());
    await click("Start");
    await click("飯");
    expect(document.body.textContent).toContain("rice, a meal");
    await click("Next");
    for (let i = 0; i < 5; i += 1) await click("Not yet");
    await click("I can't play sound right now");
    await click("I can't speak right now");
    await click("Save and start");

    expect(calls.onLaneChange).toHaveBeenCalledWith("cantonese");
    expect(calls.onSaveLevelSet).toHaveBeenCalledExactlyOnceWith({
      lane: "cantonese", ear_band: 1, tone_score: 0, read_band: 1, speak_band: 1, summary: "Onboarding: Kids mode",
    });
    expect(calls.onPrefsChange).toHaveBeenCalledExactlyOnceWith({
      audience_preset: "kids", heritage_tolerance: false, strictness: "gentle", reading_mode: "reading",
      onboarding_completed: true, avatar_id: "frog",
    });
    expect(calls.onClose).toHaveBeenCalled();
  });

  test("leaving the voice step stops the microphone", async () => {
    const stop = vi.fn();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } });
    vi.stubGlobal("AudioContext", class {
      sampleRate = 48_000;
      resume = async () => {};
      close = async () => {};
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData() {} });
      createMediaStreamSource = () => ({ connect() {} });
    });
    await act(async () => root.render(<OnboardingModal open lane="cantonese" prefs={defaultUserPrefs} {...handlers()} />));
    await click("Kids mode");
    await click("Start");
    await click("飯");
    await click("Next");
    for (let i = 0; i < 5; i += 1) await click("Not yet");
    await click("I can't play sound right now");
    await act(async () => document.querySelector<HTMLElement>(".ob-play")?.click());
    expect(document.querySelector(".ob-play")?.textContent).toContain("Listening");
    expect(stop).not.toHaveBeenCalled();
    await click("I can't speak right now");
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
