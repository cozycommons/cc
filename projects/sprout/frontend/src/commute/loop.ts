import type { ClipPlaybackEngine } from "./audioPlayer";
import type { ChimePlayer } from "./chime";
import type { MediaSessionBridge } from "./mediaSession";
import type { CommuteTrack } from "./queue";

export const PAUSE_OPTIONS = [2_000, 3_500, 5_000] as const;
export type PauseDurationMs = (typeof PAUSE_OPTIONS)[number];

export const SPEED_OPTIONS = [0.8, 1] as const;
export type ReplaySpeed = (typeof SPEED_OPTIONS)[number];

export const BETWEEN_TRACKS_MS = 650;
const ERROR_SKIP_MS = 350;

export type CommuteStage = "idle" | "loading" | "first" | "pause" | "replay" | "between" | "paused" | "error";

export interface CommuteState {
  index: number;
  lap: number;
  stage: CommuteStage;
  playing: boolean;
  pauseMs: PauseDurationMs;
  replaySpeed: ReplaySpeed;
  chimes: boolean;
  pauseStartedAt: number | null;
  error: string | null;
}

export interface CommuteLoopOptions {
  tracks: readonly CommuteTrack[];
  audio: ClipPlaybackEngine;
  chime?: ChimePlayer;
  mediaSession?: MediaSessionBridge;
  pauseMs?: PauseDurationMs;
  replaySpeed?: ReplaySpeed;
  chimes?: boolean;
  betweenMs?: number;
  now?: () => number;
  onStateChange?: (state: CommuteState) => void;
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class CommuteLoopController {
  private readonly tracks: readonly CommuteTrack[];
  private readonly audio: ClipPlaybackEngine;
  private readonly chime?: ChimePlayer;
  private readonly mediaSession?: MediaSessionBridge;
  private readonly betweenMs: number;
  private readonly now: () => number;
  private readonly onStateChange?: (state: CommuteState) => void;

  private activeRun: AbortController | null = null;
  private consecutiveFailures = 0;
  private disposed = false;
  private _state: CommuteState;

  constructor(options: CommuteLoopOptions) {
    this.tracks = options.tracks;
    this.audio = options.audio;
    this.chime = options.chime;
    this.mediaSession = options.mediaSession;
    this.betweenMs = options.betweenMs ?? BETWEEN_TRACKS_MS;
    this.now = options.now ?? (() => Date.now());
    this.onStateChange = options.onStateChange;
    this._state = {
      index: 0,
      lap: 1,
      stage: "idle",
      playing: false,
      pauseMs: options.pauseMs ?? 3_500,
      replaySpeed: options.replaySpeed ?? 0.8,
      chimes: options.chimes ?? true,
      pauseStartedAt: null,
      error: null,
    };
    this.syncMediaSession();
  }

  get state(): CommuteState {
    return this._state;
  }

  get currentTrack(): CommuteTrack | null {
    return this.tracks[this._state.index] ?? null;
  }

  private setState(patch: Partial<CommuteState>): void {
    this._state = { ...this._state, ...patch };
    this.syncMediaSession();
    this.onStateChange?.(this._state);
  }

  private syncMediaSession(): void {
    if (!this.mediaSession) return;
    const playbackState: MediaSessionPlaybackState = this._state.playing
      ? "playing"
      : this._state.stage === "paused"
        ? "paused"
        : "none";
    this.mediaSession.update(this.currentTrack, playbackState);
  }

  private cancelRun(): void {
    if (this.activeRun) {
      const current = this.activeRun;
      this.activeRun = null;
      current.abort();
    }
    this.audio.stop();
  }

  play(): void {
    if (this.disposed || this.tracks.length === 0) return;
    if (this._state.playing && this.activeRun && !this.activeRun.signal.aborted) return;
    this.consecutiveFailures = 0;
    this.startLoop();
  }

  pause(): void {
    if (this.disposed) return;
    this.cancelRun();
    if (this._state.playing || this._state.stage !== "idle") {
      this.setState({ playing: false, stage: "paused", pauseStartedAt: null });
    }
  }

  togglePlay(): void {
    if (this._state.playing) this.pause();
    else this.play();
  }

  next(): void {
    if (this.disposed || this.tracks.length === 0) return;
    const wasPlaying = this._state.playing;
    this.cancelRun();
    const nextIndex = (this._state.index + 1) % this.tracks.length;
    const nextLap = nextIndex === 0 && this.tracks.length > 1 ? this._state.lap + 1 : this._state.lap;
    this.consecutiveFailures = 0;
    this.setState({ index: nextIndex, lap: nextLap, pauseStartedAt: null, error: null });
    if (wasPlaying) this.startLoop();
  }

  previous(): void {
    if (this.disposed || this.tracks.length === 0) return;
    const wasPlaying = this._state.playing;
    this.cancelRun();
    const prevIndex = (this._state.index - 1 + this.tracks.length) % this.tracks.length;
    this.consecutiveFailures = 0;
    this.setState({ index: prevIndex, pauseStartedAt: null, error: null });
    if (wasPlaying) this.startLoop();
  }

  setPauseMs(pauseMs: PauseDurationMs): void {
    this.setState({ pauseMs });
  }

  setReplaySpeed(replaySpeed: ReplaySpeed): void {
    this.setState({ replaySpeed });
  }

  setChimes(chimes: boolean): void {
    this.setState({ chimes });
  }

  private startLoop(): void {
    this.cancelRun();
    const run = new AbortController();
    this.activeRun = run;
    void this.runFromCurrent(run);
  }

  private async runFromCurrent(run: AbortController): Promise<void> {
    const { signal } = run;
    while (!signal.aborted && !this.disposed && this.tracks.length > 0) {
      const track = this.tracks[this._state.index];
      if (!track) break;

      const upcoming = this.tracks[(this._state.index + 1) % this.tracks.length];
      if (upcoming && upcoming !== track) {
        void this.audio.prepare?.([upcoming.audioRef]).catch(() => undefined);
      }

      this.setState({ playing: true, stage: "first", pauseStartedAt: null, error: null });
      const firstOk = await this.audio.playClip(track.audioRef, 1, signal);
      if (signal.aborted || this.disposed) return;

      if (!firstOk) {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= this.tracks.length) {
          this.activeRun = null;
          this.setState({
            playing: false,
            stage: "error",
            pauseStartedAt: null,
            error: "Clip audio isn't available right now.",
          });
          return;
        }
        const okToSkip = await waitAbortable(ERROR_SKIP_MS, signal);
        if (!okToSkip || signal.aborted || this.disposed) return;
        this.advanceIndex();
        continue;
      }

      this.consecutiveFailures = 0;
      if (this._state.chimes) this.chime?.play("think");

      this.setState({ playing: true, stage: "pause", pauseStartedAt: this.now() });
      const waited = await waitAbortable(this._state.pauseMs, signal);
      if (!waited || signal.aborted || this.disposed) return;

      this.setState({ playing: true, stage: "replay", pauseStartedAt: null });
      const replayOk = await this.audio.playClip(track.audioRef, this._state.replaySpeed, signal);
      if (signal.aborted || this.disposed) return;

      if (replayOk && this._state.chimes) {
        this.chime?.play("next");
      }

      this.setState({ playing: true, stage: "between", pauseStartedAt: null });
      const breathed = await waitAbortable(this.betweenMs, signal);
      if (!breathed || signal.aborted || this.disposed) return;

      this.advanceIndex();
    }
  }

  private advanceIndex(): void {
    const nextIndex = (this._state.index + 1) % this.tracks.length;
    const nextLap = nextIndex === 0 ? this._state.lap + 1 : this._state.lap;
    this.setState({ index: nextIndex, lap: nextLap, pauseStartedAt: null });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelRun();
    this.mediaSession?.dispose();
    this.chime?.dispose();
    this.audio.dispose();
  }
}
