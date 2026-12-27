import { useEffect, useRef, type RefObject } from "react";
import { nativeBridge, type AudioState, type NativeBridge, type ToNativeFields } from "./nativeBridge";

/** iOS can pause a page's media just before it reports the page as hidden. */
const PAUSED_BY_SYSTEM_MS = 750;
const REPORT_MS = 1_500;
const END_MARGIN_SEC = 0.25;

export interface NativeTrack {
  id: string;
  title: string;
  artist: string;
  kind: NonNullable<ToNativeFields<"audio.load">["kind"]>;
  /** Opens another track for a lock screen button. False when there is none. */
  onRemote?: (command: "next" | "previous") => boolean;
  /** Set on a track that `onRemote` opened, so the sound carries on. */
  startNow?: boolean;
}

/** Each start gets its own number, because the same track can be started again before an older one is cleaned up. */
let starts = 0;
let loadedStart = 0;

const inPictureInPicture = (media: HTMLMediaElement) =>
  document.pictureInPictureElement === media ||
  ("webkitPresentationMode" in media && media.webkitPresentationMode === "picture-in-picture");

/**
 * A page falls silent when the phone locks. While it is hidden the native iOS shell plays the same address with lock
 * screen controls. When the page is back it takes over from the time the shell reached.
 */
export function attachNativePlayback(bridge: NativeBridge, media: HTMLMediaElement, track: () => NativeTrack): () => void {
  if (!bridge.available) return () => undefined;
  let away: { start: number; id: string; position: number; state: AudioState | null } | null = null;
  let turn = 0;
  let moving = false;
  let pausedAt = -Infinity;

  /** The shell reports time 0 until its first seek lands. */
  const landed = (session: NonNullable<typeof away>, state: AudioState) =>
    state.id === session.id &&
    (state.error !== undefined ||
      (state.duration > 0 && !state.seeking && (state.time >= session.position - 1 || state.heard.length > 0)));

  const stop = (start: number) => {
    if (loadedStart !== start) return;
    loadedStart = 0;
    bridge.post("audio.stop", {});
  };

  const leave = (startNow = false) => {
    turn += 1;
    if (away) return;
    const wasPlaying = startNow || !media.paused || Date.now() - pausedAt < PAUSED_BY_SYSTEM_MS;
    const url = media.currentSrc || media.src;
    if (!wasPlaying || media.ended || inPictureInPicture(media) || !url.startsWith("https://")) return;
    const { id, title, artist, kind } = track();
    const position = media.currentTime;
    if (!bridge.post("audio.load", { id, url, title, artist, position, rate: media.playbackRate || 1, autoplay: true, kind })) return;
    loadedStart = ++starts;
    away = { start: loadedStart, id, position, state: null };
    bridge.post("audio.volume", { volume: media.volume, muted: media.muted });
    media.pause();
  };

  const back = async () => {
    const session = away;
    if (!session) return;
    const mine = ++turn;
    const state = (await bridge.next("audio.state", (message) => landed(session, message), REPORT_MS)) ?? session.state;
    if (mine !== turn || away !== session) return;
    away = null;
    stop(session.start);
    if (state && state.error === undefined) {
      media.currentTime = state.ended ? Math.max(0, state.duration - END_MARGIN_SEC) : state.time;
    }
    if (!state || state.ended || !state.paused) media.play().catch(() => undefined);
  };

  const visibility = () => {
    if (document.hidden) leave();
    else void back();
  };
  const played = () => {
    pausedAt = -Infinity;
    if (away) media.pause();
    else if (document.hidden) leave();
  };
  const paused = () => {
    pausedAt = Date.now();
  };
  const stops = [
    bridge.on("audio.state", (state) => {
      if (away && landed(away, state)) away.state = state;
    }),
    bridge.on("audio.remote", ({ command }) => {
      if (away) moving = track().onRemote?.(command) ?? false;
    }),
  ];
  document.addEventListener("visibilitychange", visibility);
  media.addEventListener("play", played);
  media.addEventListener("pause", paused);
  if (track().startNow) {
    if (document.hidden) leave(true);
    else media.play().catch(() => undefined);
  }

  return () => {
    stops.forEach((stop) => stop());
    document.removeEventListener("visibilitychange", visibility);
    media.removeEventListener("play", played);
    media.removeEventListener("pause", paused);
    turn += 1;
    if (!away) return;
    const { start } = away;
    away = null;
    if (!moving) return stop(start);
    // The next track replaces this one. If it never loads, the shell must not keep this one once the page is back.
    bridge.post("audio.pause", {});
    const reclaim = () => {
      if (document.hidden) return;
      document.removeEventListener("visibilitychange", reclaim);
      stop(start);
    };
    document.addEventListener("visibilitychange", reclaim);
  };
}

export function useNativePlayback(media: RefObject<HTMLMediaElement | null>, track: NativeTrack): void {
  const latest = useRef(track);
  latest.current = track;
  useEffect(() => (media.current ? attachNativePlayback(nativeBridge, media.current, () => latest.current) : undefined), [media]);
}
