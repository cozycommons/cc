import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defaultUserPrefs } from "../../../src/contracts/defaults.ts";
import { FeedManifest, WatchClipV3 } from "../../../src/contracts/watch.ts";
import clipJson from "../../../tests/fixtures/clip.json";
import feedJson from "../../../tests/fixtures/feed.json";
import graphJson from "../../../tests/fixtures/graph.json";
import { clearFridgeDataCache } from "../fridgeData";
import { clearPublished } from "../graph/feed";
import { clearOfflineLibraryRegistry, clearPlayedClips } from "../offline/offlinePack";
import { WatchView } from "../watch/WatchView";
import {
  appendClipAttempt,
  applyNudgeAction,
  clearTunerStore,
  clipUniqueWordCount,
  EASIER_SPEED,
  effectiveBand,
  emptyLaneState,
  evaluateLiveTunerNudge,
  evaluateTunerNudge,
  isEasyClip,
  isHardClip,
  loadTunerStore,
  rankCardsForTargetBand,
  RING_BUFFER_SIZE,
  saveTunerStore,
  tapDensity,
} from "./tuner";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const baseFeed = FeedManifest.parse(feedJson);
const baseClip = WatchClipV3.parse(clipJson);
const rename = <T,>(value: T, id: string): T =>
  JSON.parse(JSON.stringify(value).replaceAll("egg-waffle-stand", id)) as T;

describe("adaptive i+1 tuner engine", () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearTunerStore();
  });

  test("computes tap density and classifies hard vs easy clips accurately", () => {
    expect(clipUniqueWordCount(baseClip)).toBeGreaterThan(8);
    expect(tapDensity(3, 10)).toBeCloseTo(0.3);
    expect(tapDensity(2, 8)).toBeCloseTo(0.25);
    expect(tapDensity(5, 0)).toBe(0);

    // Strictly > 25% tapped OR >= 3 replays
    expect(isHardClip({ uniqueWords: 8, taps: 2, replays: 0 })).toBe(false); // exactly 25%
    expect(isHardClip({ uniqueWords: 8, taps: 3, replays: 0 })).toBe(true); // 37.5%
    expect(isHardClip({ uniqueWords: 10, taps: 0, replays: 2 })).toBe(false);
    expect(isHardClip({ uniqueWords: 10, taps: 0, replays: 3 })).toBe(true);

    // Easy: 0-1 taps and 0 replays and not hard
    expect(isEasyClip({ uniqueWords: 10, taps: 0, replays: 0 })).toBe(true);
    expect(isEasyClip({ uniqueWords: 10, taps: 1, replays: 0 })).toBe(true);
    expect(isEasyClip({ uniqueWords: 10, taps: 2, replays: 0 })).toBe(false);
    expect(isEasyClip({ uniqueWords: 10, taps: 0, replays: 1 })).toBe(false);
    expect(isEasyClip({ uniqueWords: 2, taps: 1, replays: 0 })).toBe(false); // 50% tapped is hard, not easy
    expect(isEasyClip({ uniqueWords: 0, taps: 0, replays: 0 })).toBe(false);
  });

  test("maintains a bounded client-side ring buffer in localStorage", () => {
    let lane = emptyLaneState();
    for (let i = 0; i < RING_BUFFER_SIZE + 5; i += 1) {
      lane = appendClipAttempt(lane, {
        clipId: `clip-${i}`,
        band: 2,
        uniqueWords: 12,
        taps: 1,
        replays: 0,
        recordedAt: 1000 + i,
      });
    }
    expect(lane.history).toHaveLength(RING_BUFFER_SIZE);
    expect(lane.history[0].clipId).toBe("clip-5");
    expect(lane.history.at(-1)?.clipId).toBe(`clip-${RING_BUFFER_SIZE + 4}`);
    expect(lane.totalRecorded).toBe(RING_BUFFER_SIZE + 5);

    const store = loadTunerStore();
    store.lanes.cantonese = lane;
    saveTunerStore(store);

    const reloaded = loadTunerStore();
    expect(reloaded.lanes.cantonese.history).toHaveLength(RING_BUFFER_SIZE);
    expect(reloaded.lanes.cantonese.totalRecorded).toBe(RING_BUFFER_SIZE + 5);

    // Recovers gracefully from corrupt storage
    window.localStorage.setItem("sprout:adaptive-tuner:v1", "{bad-json");
    expect(loadTunerStore().lanes.cantonese.history).toEqual([]);
  });

  test("triggers easier nudge after 2 consecutive hard clips (>25% taps or 3+ replays) and respects cooldown", () => {
    let state = emptyLaneState();
    state = appendClipAttempt(state, { clipId: "c1", band: 3, uniqueWords: 10, taps: 3, replays: 0 });
    expect(evaluateTunerNudge(state, 3, 1)).toBeNull();

    // 2nd hard clip via replays (even with 0 taps)
    state = appendClipAttempt(state, { clipId: "c2", band: 3, uniqueWords: 10, taps: 0, replays: 3 });
    const nudge = evaluateTunerNudge(state, 3, 1);
    expect(nudge).toEqual({
      direction: "easier",
      message: "Want a slightly easier clip next?",
      targetBand: 2,
      suggestedSpeed: EASIER_SPEED,
      reason: "replays",
    });

    // Accepting lowers effective band by 1 and starts cooldown
    const accepted = applyNudgeAction(state, "accept", nudge!, 3);
    expect(effectiveBand(3, accepted.bandOffset)).toBe(2);
    expect(evaluateTunerNudge(accepted, 3, 0.85)).toBeNull();

    // 1 more hard clip does not re-trigger; 2 fresh hard clips do
    const afterOneMore = appendClipAttempt(accepted, { clipId: "c3", band: 2, uniqueWords: 10, taps: 4, replays: 0 });
    expect(evaluateTunerNudge(afterOneMore, 3, 0.85)).toBeNull();
    const afterTwoMore = appendClipAttempt(afterOneMore, { clipId: "c4", band: 2, uniqueWords: 10, taps: 4, replays: 0 });
    const secondNudge = evaluateTunerNudge(afterTwoMore, 3, 0.85);
    expect(secondNudge).toMatchObject({ direction: "easier", targetBand: 1, suggestedSpeed: null });

    // At band 1 and speed 0.85, no further easier nudge is emitted
    const atFloor = applyNudgeAction(afterTwoMore, "accept", secondNudge!, 3);
    const floorHard1 = appendClipAttempt(atFloor, { clipId: "c5", band: 1, uniqueWords: 10, taps: 5, replays: 0 });
    const floorHard2 = appendClipAttempt(floorHard1, { clipId: "c6", band: 1, uniqueWords: 10, taps: 5, replays: 0 });
    expect(evaluateTunerNudge(floorHard2, 3, 0.85)).toBeNull();
    // But at speed 1.0, band 1 still offers 0.85x speed!
    expect(evaluateTunerNudge(floorHard2, 3, 1)).toMatchObject({
      direction: "easier",
      targetBand: 1,
      suggestedSpeed: 0.85,
    });
  });

  test("triggers harder i+1 nudge after 3 consecutive easy clips (0-1 taps) and stops at Band 4", () => {
    let state = emptyLaneState();
    state = appendClipAttempt(state, { clipId: "e1", band: 2, uniqueWords: 10, taps: 0, replays: 0 });
    state = appendClipAttempt(state, { clipId: "e2", band: 2, uniqueWords: 10, taps: 1, replays: 0 });
    expect(evaluateTunerNudge(state, 2, 1)).toBeNull();

    state = appendClipAttempt(state, { clipId: "e3", band: 2, uniqueWords: 10, taps: 1, replays: 0 });
    const nudge = evaluateTunerNudge(state, 2, 1);
    expect(nudge).toEqual({
      direction: "harder",
      message: "Ready for a faster/richer clip?",
      targetBand: 3,
      suggestedSpeed: null,
      reason: "easy-streak",
    });

    // Dismissing keeps band unchanged and clears nudge
    const dismissed = applyNudgeAction(state, "dismiss", nudge!, 2);
    expect(effectiveBand(2, dismissed.bandOffset)).toBe(2);
    expect(evaluateTunerNudge(dismissed, 2, 1)).toBeNull();

    // Accepting nudges band up to 3
    const accepted = applyNudgeAction(state, "accept", nudge!, 2);
    expect(effectiveBand(2, accepted.bandOffset)).toBe(3);

    // Already at Band 4 -> no Band 5 suggestion
    let maxState = emptyLaneState();
    for (const id of ["m1", "m2", "m3"]) {
      maxState = appendClipAttempt(maxState, { clipId: id, band: 4, uniqueWords: 10, taps: 0, replays: 0 });
    }
    expect(evaluateTunerNudge(maxState, 4, 1)).toBeNull();
  });

  test("evaluateLiveTunerNudge surfaces hard nudge immediately on the 2nd struggling clip", () => {
    const oneHard = appendClipAttempt(emptyLaneState(), {
      clipId: "h1",
      band: 3,
      uniqueWords: 10,
      taps: 4,
      replays: 0,
    });
    expect(
      evaluateLiveTunerNudge(oneHard, { clipId: "h2", band: 3, uniqueWords: 10, taps: 2, replays: 0 }, 3, 1),
    ).toBeNull();
    expect(
      evaluateLiveTunerNudge(oneHard, { clipId: "h2", band: 3, uniqueWords: 10, taps: 3, replays: 0 }, 3, 1),
    ).toMatchObject({
      direction: "easier",
      message: "Want a slightly easier clip next?",
      targetBand: 2,
      suggestedSpeed: 0.85,
    });
  });

  test("ranks Watch feed cards toward the nudged i+1 target band", () => {
    const cards = [1, 2, 3, 4].map((band) => ({
      ...rename(baseFeed.clips[0], `b${band}`),
      band,
    }));

    expect(rankCardsForTargetBand(cards, 3, "harder").map((c) => c.clipId)).toEqual(["b3", "b4", "b2", "b1"]);
    expect(rankCardsForTargetBand(cards, 1, "easier").map((c) => c.clipId)).toEqual(["b1", "b2", "b3", "b4"]);
    expect(rankCardsForTargetBand(cards, 2, "easier").map((c) => c.clipId)).toEqual(["b2", "b1", "b3", "b4"]);
  });
});

describe("WatchView adaptive nudge UI integration", () => {
  const PAGE = 800;
  let container: HTMLDivElement;

  beforeEach(() => {
    window.localStorage.clear();
    clearFridgeDataCache();
    clearPublished();
    clearOfflineLibraryRegistry();
    clearPlayedClips();
    clearTunerStore();
    if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
    Element.prototype.scrollIntoView ??= () => undefined;
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("wt-slide") ? PAGE : 0;
    });
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    let urlCounter = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:ad-${(urlCounter += 1)}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    container = document.body.appendChild(document.createElement("div"));
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("shows dismissible easier-clip pill after 2 hard clips and applies 0.85x speed on accept", async () => {
    const ids = ["c-a", "c-b", "c-c", "c-d"];
    const feed = FeedManifest.parse({
      ...feedJson,
      gluePacks: [],
      clips: ids.map((id, i) => ({ ...rename(feedJson.clips[0], id), band: i === 3 ? 1 : 3 })),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/ticket")) return Response.json({ base_url: "https://files.example/c/", expires_at: "2099-01-01T00:00:00Z" });
        if (url.endsWith("/warm")) return Response.json({ items: [] });
        if (url.endsWith("/feed.json")) return Response.json(feed);
        if (url.endsWith("/graph.json")) return Response.json(graphJson);
        if (url.endsWith("/clip.json")) return Response.json(rename(clipJson, url.split("/").at(-2) ?? "c-a"));
        if (url.endsWith(".mp4")) return new Response("video");
        if (url === "/api/sprout/words") return Response.json({ words: [], known: [], lines: [] });
        return new Response("Not Found", { status: 404 });
      }),
    );

    // Pre-seed 1 hard clip in localStorage; tapping >25% words on current clip completes the 2-clip streak
    const seeded = loadTunerStore();
    seeded.lanes.cantonese = appendClipAttempt(seeded.lanes.cantonese, {
      clipId: "prior-hard",
      band: 3,
      uniqueWords: 10,
      taps: 4,
      replays: 0,
    });
    saveTunerStore(seeded);

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <WatchView
          active
          feedLibrary={{
            library_id: "lib-ad",
            label: "sprout-watch-feed",
            kind: "media",
            entry: "",
            app: "sprout",
            member_count: 1,
            bytes: 1,
            published_at: "2026-12-20T00:00:00Z",
          }}
          level={{
            lane: "cantonese",
            ear_band: 3,
            tone_score: 0.8,
            read_band: 2,
            speak_band: 2,
            summary: "Band 3 listener",
            updated_at: "2026-12-20T00:00:00Z",
          }}
          focus={null}
          lane="cantonese"
          userId="u1"
          prefs={defaultUserPrefs}
          onOpenDisplay={vi.fn()}
          onOpenCourses={vi.fn()}
          onPrefsChange={vi.fn(async () => undefined)}
          onOpenClip={vi.fn()}
          onOpenCourseLesson={vi.fn()}
          onShadow={vi.fn()}
          onStateChanged={vi.fn(async () => undefined)}
        />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // Tap 5 distinct words (>25% of the clip's unique words) and close popover
    const currentSlide = () => container.querySelector<HTMLElement>('[data-current="true"]')!;
    const wordButtons = [...currentSlide().querySelectorAll<HTMLButtonElement>(".wt-word")];
    expect(wordButtons.length).toBeGreaterThanOrEqual(5);
    for (const btn of wordButtons.slice(0, 5)) {
      await act(async () => btn.click());
    }
    const closePop = container.querySelector<HTMLButtonElement>('[aria-label="Close word lookup"]');
    await act(async () => closePop?.click());

    const pill = container.querySelector<HTMLElement>('[data-testid="tuner-pill"]');
    expect(pill).toBeTruthy();
    expect(pill?.textContent).toContain("Want a slightly easier clip next?");

    const acceptBtn = pill?.querySelector<HTMLButtonElement>(".ad-pill-act");
    expect(acceptBtn?.textContent).toContain("0.85×");
    await act(async () => acceptBtn?.click());

    expect(container.querySelector('[data-testid="tuner-pill"]')).toBeNull();
    expect(loadTunerStore().lanes.cantonese.bandOffset).toBe(-1);
    const speedBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.getAttribute("aria-label")?.startsWith("Speed "),
    );
    expect(speedBtn?.getAttribute("aria-label")).toBe("Speed 0.85×");

    await act(async () => root.unmount());
  });

  test("shows faster/richer clip pill after 3 easy swipes and supports step-up or dismiss", async () => {
    const ids = ["e-1", "e-2", "e-3", "e-4"];
    const feed = FeedManifest.parse({
      ...feedJson,
      gluePacks: [],
      clips: ids.map((id, i) => ({ ...rename(feedJson.clips[0], id), band: i === 3 ? 3 : 2 })),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/ticket")) return Response.json({ base_url: "https://files.example/c/", expires_at: "2099-01-01T00:00:00Z" });
        if (url.endsWith("/warm")) return Response.json({ items: [] });
        if (url.endsWith("/feed.json")) return Response.json(feed);
        if (url.endsWith("/graph.json")) return Response.json(graphJson);
        if (url.endsWith("/clip.json")) return Response.json(rename(clipJson, url.split("/").at(-2) ?? "e-1"));
        if (url.endsWith(".mp4")) return new Response("video");
        if (url === "/api/sprout/words") return Response.json({ words: [], known: [], lines: [] });
        return new Response("Not Found", { status: 404 });
      }),
    );

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <WatchView
          active
          feedLibrary={{
            library_id: "lib-easy",
            label: "sprout-watch-feed",
            kind: "media",
            entry: "",
            app: "sprout",
            member_count: 1,
            bytes: 1,
            published_at: "2026-12-20T00:00:00Z",
          }}
          level={{
            lane: "cantonese",
            ear_band: 2,
            tone_score: 0.8,
            read_band: 2,
            speak_band: 2,
            summary: "Band 2 listener",
            updated_at: "2026-12-20T00:00:00Z",
          }}
          focus={null}
          lane="cantonese"
          userId="u1"
          prefs={defaultUserPrefs}
          onOpenDisplay={vi.fn()}
          onOpenCourses={vi.fn()}
          onPrefsChange={vi.fn(async () => undefined)}
          onOpenClip={vi.fn()}
          onOpenCourseLesson={vi.fn()}
          onShadow={vi.fn()}
          onStateChanged={vi.fn(async () => undefined)}
        />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const scroller = container.querySelector<HTMLElement>('[data-testid="watch-feed"]')!;
    for (const page of [1, 2, 3]) {
      scroller.scrollTop = page * PAGE;
      await act(async () => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
    }

    const pill = container.querySelector<HTMLElement>('[data-testid="tuner-pill"]');
    expect(pill).toBeTruthy();
    expect(pill?.textContent).toContain("Ready for a faster/richer clip?");

    const stepUpBtn = pill?.querySelector<HTMLButtonElement>(".ad-pill-act");
    await act(async () => stepUpBtn?.click());
    expect(container.querySelector('[data-testid="tuner-pill"]')).toBeNull();
    expect(loadTunerStore().lanes.cantonese.bandOffset).toBe(1);

    await act(async () => root.unmount());
  });
});
