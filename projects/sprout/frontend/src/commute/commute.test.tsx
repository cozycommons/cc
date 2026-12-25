import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SavedLine, SavedWord } from "../../../src/contracts/words.ts";
import type { EarCard } from "../api";
import type { StudyItem } from "../words/session";
import type { ClipPlaybackEngine } from "./audioPlayer";
import type { ChimeCue, ChimePlayer } from "./chime";
import { CommutePlayer } from "./CommutePlayer";
import { BETWEEN_TRACKS_MS, CommuteLoopController, type CommuteState } from "./loop";
import { artistForLane, registerMediaSession, titleForTrack } from "./mediaSession";
import { buildCommuteQueue, type CommuteTrack } from "./queue";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeCard(id: string, text: string, english: string, dueAt: number): EarCard {
  return {
    id,
    source_kind: "watch",
    source_id: `cantonese:${text}`,
    pack_id: "",
    canto_trad: text,
    canto_jyutping: "jyut1",
    mando_trad: "",
    mando_pinyin: "",
    english,
    bridge_note: "",
    stability: 1,
    difficulty: 5,
    reps: 1,
    lapses: 0,
    due_at: dueAt,
    last_reviewed_at: null,
    created_at: "2026-12-20T00:00:00Z",
  };
}

function makeSaved(cardId: string, word: string, path: string | null): SavedWord {
  return {
    card_id: cardId,
    lane: "cantonese",
    word,
    reading: "jyut1",
    clip_id: "clip-1",
    line_id: "l1",
    word_id: "w1",
    line_text: `${word}呀`,
    line_english: "Example context",
    clip_audio_ref: path ? { label: "sprout-watch-feed", path } : null,
    memory_trick: "",
    created_at: "2026-12-20T00:00:00Z",
  };
}

function makeItem(card: EarCard, saved: SavedWord | null): StudyItem {
  return {
    card,
    saved,
    lane: saved?.lane ?? "cantonese",
    text: card.canto_trad || card.mando_trad,
    reading: card.canto_jyutping || card.mando_pinyin,
    bridge: "",
  };
}

const sampleTracks: CommuteTrack[] = [
  {
    id: "word:c1",
    kind: "word",
    lane: "cantonese",
    text: "多謝",
    reading: "do1 ze6",
    english: "thank you",
    contextText: "多謝晒",
    due: true,
    audioRef: { label: "sprout-watch-feed", path: "clips/greet/line-1.m4a" },
  },
  {
    id: "line:greet/2",
    kind: "sentence",
    lane: "mandarin",
    text: "早安",
    reading: "zǎo ān",
    english: "good morning",
    due: false,
    audioRef: { label: "sprout-watch-feed", path: "clips/greet/line-2.m4a" },
  },
];

interface PendingClip {
  path: string;
  rate: number;
  signal: AbortSignal;
  resolve: (ok: boolean) => void;
}

function makeMockAudio() {
  const pending: PendingClip[] = [];
  const played: { path: string; rate: number }[] = [];
  const prepare = vi.fn(async () => {});
  const stop = vi.fn();
  const dispose = vi.fn();

  const engine: ClipPlaybackEngine = {
    prepare,
    playClip: (ref, rate, signal) => {
      played.push({ path: ref.path, rate });
      return new Promise<boolean>((resolve) => {
        if (signal.aborted) {
          resolve(false);
          return;
        }
        let done = false;
        const entry: PendingClip = {
          path: ref.path,
          rate,
          signal,
          resolve: (ok) => finish(ok),
        };
        const finish = (ok: boolean) => {
          if (done) return;
          done = true;
          const idx = pending.indexOf(entry);
          if (idx >= 0) pending.splice(idx, 1);
          signal.removeEventListener("abort", onAbort);
          resolve(ok);
        };
        const onAbort = () => finish(false);
        signal.addEventListener("abort", onAbort, { once: true });
        pending.push(entry);
      });
    },
    stop,
    dispose,
  };

  return { engine, pending, played, prepare, stop, dispose };
}

function makeMockChime() {
  const cues: ChimeCue[] = [];
  const dispose = vi.fn();
  const player: ChimePlayer = {
    play: (cue) => cues.push(cue),
    dispose,
  };
  return { player, cues, dispose };
}

describe("buildCommuteQueue", () => {
  test("includes only real clip audio entries, prioritizes due words, and deduplicates identical clip refs", () => {
    const now = 1_000;
    const dueLate = makeItem(makeCard("c2", "你好", "hello", 900), makeSaved("c2", "你好", "clips/a/2.m4a"));
    const dueEarly = makeItem(makeCard("c1", "多謝", "thanks", 500), makeSaved("c1", "多謝", "clips/a/1.m4a"));
    const future = makeItem(makeCard("c3", "唔該", "please", 5_000), makeSaved("c3", "唔該", "clips/a/3.m4a"));
    const noAudio = makeItem(makeCard("c4", "再見", "goodbye", 100), makeSaved("c4", "再見", null));
    const manualCard = makeItem(makeCard("c5", "早晨", "morning", 100), null);

    const lines: SavedLine[] = [
      {
        clip_id: "a",
        line_id: "1",
        lane: "cantonese",
        text: "多謝晒",
        english: "thanks a lot",
        clip_audio_ref: { label: "sprout-watch-feed", path: "clips/a/1.m4a" }, // duplicate of c1
        created_at: "2026-12-20T00:00:00Z",
      },
      {
        clip_id: "a",
        line_id: "4",
        lane: "mandarin",
        text: "慢慢來",
        english: "take it slow",
        clip_audio_ref: { label: "sprout-watch-feed", path: "clips/a/4.m4a" },
        created_at: "2026-12-20T00:00:00Z",
      },
      {
        clip_id: "a",
        line_id: "5",
        lane: "mandarin",
        text: "沒問題",
        english: "no problem",
        clip_audio_ref: null, // excluded: no clip audio
        created_at: "2026-12-20T00:00:00Z",
      },
    ];

    const queue = buildCommuteQueue([dueLate, future, noAudio, dueEarly, manualCard], lines, now);
    expect(queue.map((t) => t.id)).toEqual(["word:c1", "word:c2", "word:c3", "line:a/4"]);
    expect(queue[0].due).toBe(true);
    expect(queue[2].due).toBe(false);
    expect(queue[3].kind).toBe("sentence");
  });
});

describe("registerMediaSession", () => {
  test("wires lock-screen handlers, metadata, and cleans up on dispose", () => {
    const handlers = new Map<MediaSessionAction, MediaSessionActionHandler | null>();
    const fakeSession = {
      metadata: null as MediaMetadata | null,
      playbackState: "none" as MediaSessionPlaybackState,
      setActionHandler: vi.fn((action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
        handlers.set(action, handler);
      }),
    };
    const fakeNav = { mediaSession: fakeSession } as unknown as Navigator;
    const actions = { play: vi.fn(), pause: vi.fn(), next: vi.fn(), previous: vi.fn(), stop: vi.fn() };

    const bridge = registerMediaSession(actions, fakeNav);
    expect(bridge.supported).toBe(true);

    bridge.update(sampleTracks[0], "playing");
    expect(fakeSession.playbackState).toBe("playing");
    expect(fakeSession.metadata).toMatchObject({
      title: titleForTrack(sampleTracks[0]),
      artist: artistForLane("cantonese"),
      album: "Commute Audio",
    });
    expect(titleForTrack(sampleTracks[0])).toBe("多謝 — thank you");
    expect(artistForLane("cantonese")).toBe("Sprout · Cantonese");
    expect(artistForLane("mandarin")).toBe("Sprout · Mandarin");

    handlers.get("play")?.({ action: "play" });
    handlers.get("pause")?.({ action: "pause" });
    handlers.get("nexttrack")?.({ action: "nexttrack" });
    handlers.get("previoustrack")?.({ action: "previoustrack" });
    expect(actions.play).toHaveBeenCalledOnce();
    expect(actions.pause).toHaveBeenCalledOnce();
    expect(actions.next).toHaveBeenCalledOnce();
    expect(actions.previous).toHaveBeenCalledOnce();

    bridge.dispose();
    expect(fakeSession.metadata).toBeNull();
    expect(fakeSession.playbackState).toBe("none");
    for (const action of ["play", "pause", "nexttrack", "previoustrack", "stop"] as const) {
      expect(handlers.get(action)).toBeNull();
    }
  });

  test("falls back safely when navigator.mediaSession is unavailable or rejects an action", () => {
    const unsupported = registerMediaSession(
      { play: vi.fn(), pause: vi.fn(), next: vi.fn(), previous: vi.fn() },
      {} as Navigator,
    );
    expect(unsupported.supported).toBe(false);
    expect(() => unsupported.update(sampleTracks[0], "playing")).not.toThrow();
    expect(() => unsupported.dispose()).not.toThrow();

    const throwingSession = {
      metadata: null,
      playbackState: "none",
      setActionHandler: vi.fn((action: MediaSessionAction) => {
        if (action === "stop") throw new TypeError("Unsupported action");
      }),
    };
    const bridge = registerMediaSession(
      { play: vi.fn(), pause: vi.fn(), next: vi.fn(), previous: vi.fn() },
      { mediaSession: throwingSession } as unknown as Navigator,
    );
    expect(bridge.supported).toBe(true);
    expect(() => bridge.dispose()).not.toThrow();
  });
});

describe("CommuteLoopController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("schedules first play (1x) -> pause -> replay (0.8x) -> auto-advance continuously", async () => {
    const audio = makeMockAudio();
    const chime = makeMockChime();
    const states: CommuteState[] = [];
    const controller = new CommuteLoopController({
      tracks: sampleTracks,
      audio: audio.engine,
      chime: chime.player,
      pauseMs: 3_500,
      replaySpeed: 0.8,
      onStateChange: (state) => states.push(state),
    });

    controller.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.state).toMatchObject({ index: 0, stage: "first", playing: true });
    expect(audio.played).toEqual([{ path: "clips/greet/line-1.m4a", rate: 1 }]);

    // First play ends -> chime + 3.5s pause.
    audio.pending.shift()!.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(chime.cues).toEqual(["think"]);
    expect(controller.state.stage).toBe("pause");

    await vi.advanceTimersByTimeAsync(3_400);
    expect(controller.state.stage).toBe("pause");
    expect(audio.played).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(100);
    expect(controller.state.stage).toBe("replay");
    expect(audio.played.at(-1)).toEqual({ path: "clips/greet/line-1.m4a", rate: 0.8 });

    // Replay ends -> next chime + brief gap -> advances to track 2.
    audio.pending.shift()!.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(chime.cues).toEqual(["think", "next"]);
    expect(controller.state.stage).toBe("between");

    await vi.advanceTimersByTimeAsync(BETWEEN_TRACKS_MS);
    expect(controller.state).toMatchObject({ index: 1, lap: 1, stage: "first" });
    expect(audio.played.at(-1)).toEqual({ path: "clips/greet/line-2.m4a", rate: 1 });

    // Complete track 2 -> wraps to track 0, lap 2.
    controller.setPauseMs(2_000);
    controller.setReplaySpeed(1);
    controller.setChimes(false);

    audio.pending.shift()!.resolve(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(audio.played.at(-1)).toEqual({ path: "clips/greet/line-2.m4a", rate: 1 });
    expect(chime.cues).toEqual(["think", "next"]); // muted chimes stayed silent

    audio.pending.shift()!.resolve(true);
    await vi.advanceTimersByTimeAsync(BETWEEN_TRACKS_MS);
    expect(controller.state).toMatchObject({ index: 0, lap: 2, stage: "first" });

    controller.dispose();
    expect(audio.dispose).toHaveBeenCalledOnce();
    expect(chime.dispose).toHaveBeenCalledOnce();
  });

  test("handles pause, resume, next, previous, and clip failure fallback", async () => {
    const audio = makeMockAudio();
    const controller = new CommuteLoopController({
      tracks: sampleTracks,
      audio: audio.engine,
    });

    controller.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.state.index).toBe(0);

    controller.next();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.state).toMatchObject({ index: 1, stage: "first", playing: true });

    controller.pause();
    expect(controller.state).toMatchObject({ index: 1, stage: "paused", playing: false });

    controller.previous();
    expect(controller.state).toMatchObject({ index: 0, playing: false });

    // If every clip fails consecutively, stops with a clean error message.
    controller.play();
    await vi.advanceTimersByTimeAsync(0);
    audio.pending.shift()!.resolve(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(controller.state.index).toBe(1);
    audio.pending.shift()!.resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.state).toMatchObject({ stage: "error", playing: false });
    expect(controller.state.error).toContain("isn't available");

    controller.dispose();
  });
});

describe("CommutePlayer UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test("renders lock-screen controls, runs loop without speechSynthesis, and updates speed/pause", async () => {
    const audio = makeMockAudio();
    const chime = makeMockChime();
    const speak = vi.fn();
    vi.stubGlobal("speechSynthesis", { speak, cancel: vi.fn(), getVoices: () => [] });
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <CommutePlayer
          tracks={sampleTracks}
          readingMode="both"
          feedLibrary={null}
          audioEngine={audio.engine}
          chimePlayer={chime.player}
          onClose={onClose}
        />,
      );
    });

    expect(container.querySelector('[data-surface="theater"]')).toBeTruthy();
    expect(container.textContent).toContain("多謝");
    expect(container.textContent).toContain("thank you");
    expect(container.textContent).toContain("1 / 2 · Cantonese");

    const playBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Play commute audio"]')!;
    await act(async () => { playBtn.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Listen");

    // Finish first play -> enters countdown ring pause stage.
    await act(async () => {
      audio.pending.shift()!.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector(".cm-ring")?.getAttribute("data-pausing")).toBe("true");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("3.5s pause");

    // Switch pause to 5s and speed to 1x via controls.
    const speed1x = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "1×");
    const pause5s = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "5s");
    await act(async () => {
      speed1x?.click();
      pause5s?.click();
    });

    // Skip to next track.
    const nextBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Next clip"]')!;
    await act(async () => { nextBtn.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(container.textContent).toContain("早安");
    expect(container.textContent).toContain("2 / 2 · Mandarin");
    expect(speak).not.toHaveBeenCalled();

    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Close commute audio"]')!;
    await act(async () => { closeBtn.click(); });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
