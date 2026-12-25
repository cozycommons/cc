import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Button } from "@ui-sdk/react/button";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Bell, BellOff, Headphones, Pause, Play, SkipBack, SkipForward, X } from "lucide-react";
import type { ReadingMode } from "../../../src/contracts/words.ts";
import type { FridgeLibraryItem } from "../api";
import { Surface } from "../theme/Surface";
import { createFridgeClipPlayer, type ClipPlaybackEngine } from "./audioPlayer";
import { createChimePlayer, type ChimePlayer } from "./chime";
import {
  CommuteLoopController,
  PAUSE_OPTIONS,
  SPEED_OPTIONS,
  type CommuteState,
  type PauseDurationMs,
  type ReplaySpeed,
} from "./loop";
import { registerMediaSession } from "./mediaSession";
import type { CommuteTrack } from "./queue";
import "./commute.css";

export interface CommutePlayerProps {
  tracks: readonly CommuteTrack[];
  readingMode: ReadingMode;
  feedLibrary: FridgeLibraryItem | null;
  audioEngine?: ClipPlaybackEngine;
  chimePlayer?: ChimePlayer;
  onClose: () => void;
}

function formatPause(ms: PauseDurationMs): string {
  const sec = ms / 1000;
  return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`;
}

function formatSpeed(speed: ReplaySpeed): string {
  return `${speed}×`;
}

function stageLabel(state: CommuteState): string {
  switch (state.stage) {
    case "loading":
      return "Loading clip…";
    case "first":
      return "Listen · 1×";
    case "pause":
      return `Your turn · ${formatPause(state.pauseMs)} pause`;
    case "replay":
      return state.replaySpeed < 1 ? `Slow replay · ${formatSpeed(state.replaySpeed)}` : "Replay · 1×";
    case "between":
      return "Next clip…";
    case "paused":
      return "Paused";
    case "error":
      return "Audio unavailable";
    default:
      return "Ready for hands-free loop";
  }
}

export function CommutePlayer({
  tracks,
  readingMode,
  feedLibrary,
  audioEngine,
  chimePlayer,
  onClose,
}: CommutePlayerProps) {
  const controllerRef = useRef<CommuteLoopController | null>(null);
  const [state, setState] = useState<CommuteState>({
    index: 0,
    lap: 1,
    stage: "idle",
    playing: false,
    pauseMs: 3_500,
    replaySpeed: 0.8,
    chimes: true,
    pauseStartedAt: null,
    error: null,
  });

  useEffect(() => {
    const audio = audioEngine ?? createFridgeClipPlayer(feedLibrary);
    const chime = chimePlayer ?? createChimePlayer();
    let controller: CommuteLoopController | null = null;
    const mediaSession = registerMediaSession({
      play: () => controller?.play(),
      pause: () => controller?.pause(),
      next: () => controller?.next(),
      previous: () => controller?.previous(),
      stop: () => controller?.pause(),
    });
    controller = new CommuteLoopController({
      tracks,
      audio,
      chime,
      mediaSession,
      onStateChange: setState,
    });
    controllerRef.current = controller;
    setState(controller.state);
    void audio.prepare?.(tracks.slice(0, 3).map((track) => track.audioRef)).catch(() => undefined);

    return () => {
      controller?.dispose();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [tracks, feedLibrary, audioEngine, chimePlayer]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && target.closest("input, textarea, select, [contenteditable]")) return;
      if (event.key === " ") {
        if (target?.closest("button")) return;
        event.preventDefault();
        controllerRef.current?.togglePlay();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        controllerRef.current?.next();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        controllerRef.current?.previous();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const track = tracks[state.index] ?? null;
  const readingOnly = readingMode === "reading" && Boolean(track?.reading);

  return (
    <Surface name="theater" className="cm-shell">
      <section className="cm-player" aria-label="Commute audio player" data-stage={state.stage}>
        <header className="cm-head">
          <Button className="sf-icon-btn cm-icon" aria-label="Close commute audio" onClick={onClose}>
            <X size={20} aria-hidden="true" />
          </Button>
          <div className="cm-head-meta">
            <span className="cm-kicker">
              <Headphones size={14} aria-hidden="true" /> Commute audio
            </span>
            {track && (
              <span className="cm-counter">
                {state.index + 1} / {tracks.length} · {track.lane === "cantonese" ? "Cantonese" : "Mandarin"}
              </span>
            )}
          </div>
          <Button
            className="sf-icon-btn cm-icon"
            aria-label={state.chimes ? "Mute gentle chimes" : "Enable gentle chimes"}
            aria-pressed={state.chimes}
            onClick={() => controllerRef.current?.setChimes(!state.chimes)}
          >
            {state.chimes ? <Bell size={18} aria-hidden="true" /> : <BellOff size={18} aria-hidden="true" />}
          </Button>
        </header>

        {!track ? (
          <div className="cm-empty">
            <h2>No clip audio ready yet</h2>
            <p>Save words or sentences from Watch clips to listen hands-free here.</p>
            <Button className="sf-btn" onClick={onClose}>Back to Words</Button>
          </div>
        ) : (
          <>
            <div className="cm-stage">
              <div
                className="cm-ring"
                data-pausing={state.stage === "pause"}
                data-playing={state.playing}
                style={{ "--cm-pause": `${state.pauseMs}ms` } as CSSProperties}
                aria-hidden="true"
              >
                <svg viewBox="0 0 88 88" className="cm-ring-svg">
                  <circle className="cm-ring-track" cx="44" cy="44" r="38" />
                  <circle
                    key={`${state.index}-${state.lap}-${state.stage}-${state.pauseStartedAt ?? 0}`}
                    className="cm-ring-fill"
                    cx="44"
                    cy="44"
                    r="38"
                  />
                </svg>
                <span className="cm-ring-dot" />
              </div>

              <p className="cm-status" role="status">
                {stageLabel(state)}
              </p>

              <div className="cm-card">
                <p className="cm-hanzi" lang={readingOnly ? undefined : "zh-Hant"} data-script={readingOnly ? "reading" : "hanzi"}>
                  {readingOnly ? track.reading : track.text}
                </p>
                {readingMode === "both" && track.reading && <p className="cm-reading">{track.reading}</p>}
                {track.english && <p className="cm-english">{track.english}</p>}
                {track.contextText && readingMode !== "reading" && (
                  <p className="cm-context" lang="zh-Hant">
                    {track.contextText}
                  </p>
                )}
              </div>

              {state.error && (
                <p className="cm-error" role="alert">
                  {state.error}
                </p>
              )}
            </div>

            <div className="cm-transport" role="group" aria-label="Playback controls">
              <Button
                className="cm-step"
                aria-label="Previous clip"
                disabled={tracks.length <= 1}
                onClick={() => controllerRef.current?.previous()}
              >
                <SkipBack size={26} aria-hidden="true" />
              </Button>
              <Button
                className="cm-play"
                aria-label={state.playing ? "Pause commute audio" : "Play commute audio"}
                aria-pressed={state.playing}
                onClick={() => controllerRef.current?.togglePlay()}
              >
                {state.playing ? <Pause size={34} fill="currentColor" aria-hidden="true" /> : <Play size={34} fill="currentColor" aria-hidden="true" />}
              </Button>
              <Button
                className="cm-step"
                aria-label="Next clip"
                disabled={tracks.length <= 1}
                onClick={() => controllerRef.current?.next()}
              >
                <SkipForward size={26} aria-hidden="true" />
              </Button>
            </div>

            <div className="cm-controls">
              <div className="cm-control-group">
                <span id="cm-speed-label" className="cm-label">Replay speed</span>
                <SegmentedControl
                  className="sf-seg cm-seg"
                  aria-labelledby="cm-speed-label"
                  value={String(state.replaySpeed)}
                  onValueChange={(value) => {
                    const parsed = Number(value);
                    if (parsed === 0.8 || parsed === 1) {
                      controllerRef.current?.setReplaySpeed(parsed);
                    }
                  }}
                >
                  {SPEED_OPTIONS.map((speed) => (
                    <SegmentedControlItem key={speed} value={String(speed)}>
                      {formatSpeed(speed)}
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
              </div>

              <div className="cm-control-group">
                <span id="cm-pause-label" className="cm-label">Shadow pause</span>
                <SegmentedControl
                  className="sf-seg cm-seg"
                  aria-labelledby="cm-pause-label"
                  value={String(state.pauseMs)}
                  onValueChange={(value) => {
                    const parsed = Number(value);
                    if (parsed === 2000 || parsed === 3500 || parsed === 5000) {
                      controllerRef.current?.setPauseMs(parsed);
                    }
                  }}
                >
                  {PAUSE_OPTIONS.map((ms) => (
                    <SegmentedControlItem key={ms} value={String(ms)}>
                      {formatPause(ms)}
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
              </div>
            </div>

            <p className="cm-foot">
              Real clip audio only · Lock-screen &amp; AirPods controls ready
            </p>
          </>
        )}
      </section>
    </Surface>
  );
}
