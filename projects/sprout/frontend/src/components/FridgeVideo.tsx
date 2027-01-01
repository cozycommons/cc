import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button } from "@ui-sdk/react/button";
import { Maximize2, Minimize2, RotateCcw, RotateCw, Volume2, VolumeX } from "lucide-react";
import { cleanDisplayTitle, formatTimeClock } from "../library/displayText";
import {
  clearPlaybackPosition,
  isNearVideoEnd,
  loadPlaybackPosition,
  loadPlaybackRate,
  PLAYBACK_RATES,
  savePlaybackPosition,
  savePlaybackRate,
  type PlaybackRate,
} from "../library/playbackStore";
import { useNativePlayback } from "../nativePlayback";
import "../library/library.css";

const SLOW_LOAD_MS = 6_000;
const SLOW_BUFFER_MS = 4_000;
const SAVE_INTERVAL_MS = 3_000;
const COUNTDOWN_SEC = 5;

export interface NextUpAction {
  label: string;
  title: string;
  onPlay: () => void;
}

export interface FridgeVideoProps {
  src: string;
  testId: string;
  title?: string;
  onReady: () => void;
  onError: () => void;
  onRetry?: (resumeAtSec: number) => void;
  userId?: string | null;
  mediaKey?: string;
  initialTimeSec?: number;
  nextUp?: NextUpAction | null;
  onNearEnd?: () => void;
  onEnded?: () => void;
  onSeeking?: (seconds: number) => void;
  onTimeChange?: (seconds: number, duration: number) => void;
  children?: ReactNode;
  mediaRef?: RefObject<HTMLVideoElement | null>;
  autoPlay?: boolean;
  poster?: string;
  nativeControlsOnly?: boolean;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select, [contenteditable='true']")) return true;
  return (target as HTMLElement).isContentEditable === true;
}

function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("button, a, summary, [role='button'], [role='tab'], [role='radio'], [role='menuitem']"));
}

function isArrowNavControl(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("[role='tab'], [role='tablist'], [role='radiogroup'], [role='radio'], [role='menu'], [role='slider']"));
}

export function FridgeVideo({
  src,
  testId,
  title = "",
  onReady,
  onError,
  onRetry,
  userId = null,
  mediaKey,
  initialTimeSec,
  nextUp = null,
  onNearEnd,
  onEnded,
  onSeeking,
  onTimeChange,
  children,
  mediaRef,
  autoPlay,
  poster,
  nativeControlsOnly,
}: FridgeVideoProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const internalRef = useRef<HTMLVideoElement>(null);
  const videoRef = mediaRef ?? internalRef;
  useNativePlayback(videoRef, {
    id: mediaKey ?? testId,
    title: cleanDisplayTitle(title, "Sprout lesson"),
    artist: "Sprout",
    kind: "video",
  });
  const [ready, setReady] = useState(false);
  const [slow, setSlow] = useState(false);
  const [rate, setRate] = useState<PlaybackRate>(() => loadPlaybackRate(userId));
  const [muted, setMuted] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [resumedSec, setResumedSec] = useState<number | null>(null);
  const [countdown, setCountdown] = useState<number | null>(null);

  const initialSeek =
    typeof initialTimeSec === "number" && Number.isFinite(initialTimeSec) && initialTimeSec >= 0
      ? initialTimeSec
      : mediaKey
        ? loadPlaybackPosition(userId, mediaKey)
        : 0;

  const pendingSeekRef = useRef(initialSeek);
  const lastTimeRef = useRef(initialSeek);
  const durationRef = useRef(0);
  const lastSavedAtRef = useRef(0);
  const endedRef = useRef(false);
  const nearEndFiredRef = useRef(false);
  const readyRef = useRef(false);
  const bufferTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextUpRef = useRef(nextUp);
  nextUpRef.current = nextUp;

  const clearBufferTimer = useCallback(() => {
    if (bufferTimerRef.current !== null) {
      clearTimeout(bufferTimerRef.current);
      bufferTimerRef.current = null;
    }
  }, []);

  const persistPosition = useCallback(
    (force = false) => {
      if (!mediaKey || endedRef.current) return;
      const now = Date.now();
      if (!force && now - lastSavedAtRef.current < SAVE_INTERVAL_MS) return;
      lastSavedAtRef.current = now;
      savePlaybackPosition(userId, mediaKey, lastTimeRef.current, durationRef.current || undefined);
    },
    [mediaKey, userId],
  );

  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => {
      if (!readyRef.current) setSlow(true);
    }, SLOW_LOAD_MS);
    return () => clearTimeout(timer);
  }, [ready]);

  useEffect(() => {
    const onPageHide = () => persistPosition(true);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      clearBufferTimer();
      persistPosition(true);
    };
  }, [clearBufferTimer, persistPosition]);

  useEffect(() => {
    const onFullscreenChange = () => {
      const active = document.fullscreenElement;
      setFullscreen(Boolean(active && (active === containerRef.current || active === videoRef.current)));
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  useEffect(() => {
    if (countdown === null) return;
    if (countdown <= 0) {
      setCountdown(null);
      nextUpRef.current?.onPlay();
      return;
    }
    const timer = setTimeout(() => {
      setCountdown((current) => (current === null ? null : current - 1));
    }, 1000);
    return () => clearTimeout(timer);
  }, [countdown]);

  const applyRate = useCallback(
    (nextRate: PlaybackRate) => {
      setRate(nextRate);
      savePlaybackRate(userId, nextRate);
      if (videoRef.current) videoRef.current.playbackRate = nextRate;
    },
    [userId],
  );

  const skipBy = useCallback(
    (deltaSec: number) => {
      const video = videoRef.current;
      if (!video) return;
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
      const target = Math.max(0, Math.min(duration, video.currentTime + deltaSec));
      video.currentTime = target;
      lastTimeRef.current = target;
      endedRef.current = false;
      setCountdown(null);
      onTimeChange?.(target, Number.isFinite(video.duration) ? video.duration : 0);
      persistPosition(true);
    },
    [onTimeChange, persistPosition],
  );

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => undefined);
      return;
    }
    const target = containerRef.current ?? videoRef.current;
    if (target?.requestFullscreen) {
      void target.requestFullscreen().catch(() => undefined);
    }
  }, []);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || video.ended) {
      setCountdown(null);
      endedRef.current = false;
      void Promise.resolve(video.play()).catch(() => undefined);
    } else {
      video.pause();
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      const key = event.key;
      if (key === " " || event.code === "Space") {
        if (isInteractiveControl(event.target)) return;
        event.preventDefault();
        togglePlay();
        return;
      }
      if (key === "ArrowLeft") {
        if (isArrowNavControl(event.target)) return;
        event.preventDefault();
        skipBy(-10);
        return;
      }
      if (key === "ArrowRight") {
        if (isArrowNavControl(event.target)) return;
        event.preventDefault();
        skipBy(10);
        return;
      }
      if ((key === "ArrowUp" || key === "ArrowDown") && containerRef.current?.contains(event.target as Node)) {
        const video = videoRef.current;
        if (!video) return;
        event.preventDefault();
        const delta = key === "ArrowUp" ? 0.1 : -0.1;
        video.volume = Math.max(0, Math.min(1, Number((video.volume + delta).toFixed(2))));
        if (video.volume > 0 && video.muted) {
          video.muted = false;
          setMuted(false);
        }
        return;
      }
      if (key === "f" || key === "F") {
        if (isInteractiveControl(event.target)) return;
        event.preventDefault();
        toggleFullscreen();
        return;
      }
      if (key === "m" || key === "M") {
        if (isInteractiveControl(event.target)) return;
        event.preventDefault();
        toggleMute();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [skipBy, toggleFullscreen, toggleMute, togglePlay]);

  const markReady = () => {
    clearBufferTimer();
    setSlow(false);
    const video = videoRef.current;
    if (video) {
      if (!readyRef.current) video.playbackRate = rate;
      if (Number.isFinite(video.duration) && video.duration > 0) {
        durationRef.current = video.duration;
      }
      if (pendingSeekRef.current > 0) {
        const target = pendingSeekRef.current;
        const margin = initialTimeSec == null ? 2 : 0.01;
        const maxSeek = Number.isFinite(video.duration) && video.duration > margin ? video.duration - margin : target;
        const safeTarget = Math.min(target, maxSeek);
        pendingSeekRef.current = 0;
        if (safeTarget > 0) {
          video.currentTime = safeTarget;
          lastTimeRef.current = safeTarget;
          onTimeChange?.(safeTarget, durationRef.current);
          if (!initialTimeSec && safeTarget >= 5) {
            setResumedSec(Math.floor(safeTarget));
          }
        }
      }
    }
    if (readyRef.current) return;
    readyRef.current = true;
    setReady(true);
    onReady();
  };

  const handleWaiting = () => {
    clearBufferTimer();
    bufferTimerRef.current = setTimeout(() => {
      setSlow(true);
    }, SLOW_BUFFER_MS);
  };

  const handlePlaying = () => {
    clearBufferTimer();
    setSlow(false);
    setCountdown(null);
    endedRef.current = false;
  };

  const handleTimeUpdate = () => {
    const video = videoRef.current;
    if (!video) return;
    if (pendingSeekRef.current > 0) return;
    const current = video.currentTime;
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    lastTimeRef.current = current;
    if (duration > 0) durationRef.current = duration;
    if (slow && readyRef.current) {
      clearBufferTimer();
      setSlow(false);
    }
    onTimeChange?.(current, duration);
    persistPosition(false);
    if (!nearEndFiredRef.current && isNearVideoEnd(current, duration)) {
      nearEndFiredRef.current = true;
      onNearEnd?.();
    }
  };

  const handleEnded = () => {
    endedRef.current = true;
    if (mediaKey) clearPlaybackPosition(userId, mediaKey);
    if (!nearEndFiredRef.current) {
      nearEndFiredRef.current = true;
      onNearEnd?.();
    }
    onEnded?.();
    if (nextUpRef.current) {
      setCountdown(COUNTDOWN_SEC);
    }
  };

  const handleError = () => {
    clearBufferTimer();
    persistPosition(true);
    onError();
  };

  const handleStartOver = () => {
    const video = videoRef.current;
    setResumedSec(null);
    lastTimeRef.current = 0;
    endedRef.current = false;
    if (mediaKey) clearPlaybackPosition(userId, mediaKey);
    if (video) {
      video.currentTime = 0;
      onTimeChange?.(0, durationRef.current);
    }
  };

  return (
    <div ref={containerRef} className="cl-player">
      <div className="sp-fridge-video-frame cl-player-frame">
        <video
          ref={videoRef}
          className="sp-fridge-video"
          src={src}
          controls
          playsInline
          autoPlay={autoPlay}
          poster={poster}
          crossOrigin={src.startsWith("file:") ? undefined : "anonymous"}
          preload="auto"
          onLoadedMetadata={markReady}
          onLoadedData={markReady}
          onCanPlay={markReady}
          onPlaying={handlePlaying}
          onWaiting={handleWaiting}
          onStalled={handleWaiting}
          onTimeUpdate={handleTimeUpdate}
          onPause={() => persistPosition(true)}
          onSeeking={(event) => onSeeking?.(event.currentTarget.currentTime)}
          onSeeked={() => {
            const video = videoRef.current;
            if (video) {
              lastTimeRef.current = video.currentTime;
              onTimeChange?.(video.currentTime, durationRef.current);
            }
            persistPosition(true);
          }}
          onVolumeChange={() => {
            if (videoRef.current) setMuted(videoRef.current.muted || videoRef.current.volume === 0);
          }}
          onEnded={handleEnded}
          onError={handleError}
          data-testid={testId}
        >
          {children}
        </video>
        {!ready && (
          <p role="status" className="sp-fridge-video-status">
            Fetching video…
          </p>
        )}
      </div>

      {slow && (
        <div className="cl-player-status" role="status">
          <p>Taking longer than usual. Your place is saved.</p>
          {onRetry && (
            <Button
              className="cl-player-btn"
              onClick={() => {
                persistPosition(true);
                onRetry(lastTimeRef.current);
              }}
            >
              Try again
            </Button>
          )}
        </div>
      )}

      {resumedSec !== null && (
        <div className="cl-player-resumed" role="status">
          <span>Resumed at {formatTimeClock(resumedSec)}</span>
          <Button className="cl-player-btn" onClick={handleStartOver}>
            Start over
          </Button>
        </div>
      )}

      {countdown !== null && nextUp && (
        <div className="cl-upnext" role="region" aria-label="Up next">
          <div className="cl-upnext-meta">
            <span className="cl-upnext-label">{nextUp.label}</span>
            <strong className="cl-upnext-title">{cleanDisplayTitle(nextUp.title, "Next lesson")}</strong>
            <span className="cl-upnext-timer" role="status">
              Starting in {countdown}s
            </span>
          </div>
          <div className="cl-upnext-actions">
            <Button
              className="cl-upnext-play"
              onClick={() => {
                setCountdown(null);
                nextUp.onPlay();
              }}
            >
              Play now
            </Button>
            <Button className="cl-player-btn" onClick={() => setCountdown(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {!nativeControlsOnly && <div className="cl-player-bar" role="toolbar" aria-label="Video controls">
        <div className="cl-player-group">
          <Button
            className="cl-player-btn"
            aria-label="Back 10 seconds"
            aria-keyshortcuts="ArrowLeft"
            onClick={() => skipBy(-10)}
          >
            <RotateCcw size={16} aria-hidden="true" />
            <span>10s</span>
          </Button>
          <Button
            className="cl-player-btn"
            aria-label="Forward 10 seconds"
            aria-keyshortcuts="ArrowRight"
            onClick={() => skipBy(10)}
          >
            <RotateCw size={16} aria-hidden="true" />
            <span>10s</span>
          </Button>
          <Button
            className="cl-player-btn"
            aria-label={muted ? "Unmute" : "Mute"}
            aria-pressed={muted}
            aria-keyshortcuts="m"
            onClick={toggleMute}
          >
            {muted ? <VolumeX size={16} aria-hidden="true" /> : <Volume2 size={16} aria-hidden="true" />}
          </Button>
          <Button
            className="cl-player-btn"
            aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
            aria-keyshortcuts="f"
            onClick={toggleFullscreen}
          >
            {fullscreen ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
          </Button>
        </div>
        <div className="cl-player-group" role="group" aria-label="Playback speed">
          {PLAYBACK_RATES.map((option) => (
            <Button
              key={option}
              className="cl-player-btn"
              aria-label={`Playback speed ${option}x`}
              aria-pressed={rate === option}
              onClick={() => applyRate(option)}
            >
              {option}x
            </Button>
          ))}
        </div>
      </div>}
    </div>
  );
}
