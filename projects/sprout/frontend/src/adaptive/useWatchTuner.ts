import { useCallback, useRef, useState } from "react";
import type { FeedCard, LaneType, WatchClipV3 } from "../../../src/contracts/watch.ts";
import {
  appendClipAttempt,
  applyNudgeAction,
  clipUniqueWordCount,
  effectiveBand,
  evaluateLiveTunerNudge,
  evaluateTunerNudge,
  loadTunerStore,
  saveTunerStore,
  type NudgeDirection,
  type TunerNudge,
} from "./tuner";

export interface UseWatchTunerOptions {
  lane: LaneType;
  earBand: number | null;
  clips: ReadonlyMap<string, WatchClipV3 | "failed">;
}

export interface WatchTunerHandle {
  tunedBand: number | null;
  adaptiveDirection: NudgeDirection | null;
  recordWordTap: (clipId: string, lexKey: string) => void;
  recordReplay: (clipId: string | undefined) => void;
  commitClip: (outgoingCard: FeedCard | undefined) => void;
  resetClip: (nextClipId: string) => void;
  nudgeFor: (
    card: FeedCard | undefined,
    currentClip: WatchClipV3 | "failed" | undefined,
    speed: number,
  ) => TunerNudge | null;
  actOnNudge: (
    action: "accept" | "dismiss",
    nudge: TunerNudge,
    card: FeedCard | undefined,
    currentClip: WatchClipV3 | "failed" | undefined,
    speed: number,
  ) => void;
}

export function useWatchTuner({ lane, earBand, clips }: UseWatchTunerOptions): WatchTunerHandle {
  const [store, setStore] = useState(loadTunerStore);
  const [sessionStats, setSessionStats] = useState<{ clipId: string; taps: number; replays: number }>({
    clipId: "",
    taps: 0,
    replays: 0,
  });
  const tappedLexKeysRef = useRef<Set<string>>(new Set());
  const sessionStatsRef = useRef(sessionStats);
  sessionStatsRef.current = sessionStats;
  const committedClipIdRef = useRef<string | null>(null);

  const laneState = store.lanes[lane];
  const tunedBand = effectiveBand(earBand, laneState.bandOffset);
  const adaptiveDirection = laneState.bandOffset !== 0 ? laneState.lastDirection : null;

  const resetClip = useCallback((nextClipId: string) => {
    tappedLexKeysRef.current = new Set();
    committedClipIdRef.current = null;
    const nextStats = { clipId: nextClipId, taps: 0, replays: 0 };
    sessionStatsRef.current = nextStats;
    setSessionStats(nextStats);
  }, []);

  const commitClip = useCallback(
    (outgoingCard: FeedCard | undefined) => {
      if (!outgoingCard || committedClipIdRef.current === outgoingCard.clipId) return;
      const outgoingClip = clips.get(outgoingCard.clipId);
      if (!outgoingClip || outgoingClip === "failed") return;
      const uniqueWords = clipUniqueWordCount(outgoingClip);
      if (uniqueWords <= 0) return;
      const stats = sessionStatsRef.current;
      const taps = stats.clipId === outgoingCard.clipId ? stats.taps : tappedLexKeysRef.current.size;
      const replays = stats.clipId === outgoingCard.clipId ? stats.replays : 0;
      committedClipIdRef.current = outgoingCard.clipId;
      setStore((prev) => {
        const next = {
          ...prev,
          lanes: {
            ...prev.lanes,
            [lane]: appendClipAttempt(prev.lanes[lane], {
              clipId: outgoingCard.clipId,
              band: outgoingCard.band,
              uniqueWords,
              taps,
              replays,
            }),
          },
        };
        saveTunerStore(next);
        return next;
      });
    },
    [clips, lane],
  );

  const recordWordTap = useCallback((clipId: string, lexKey: string) => {
    if (tappedLexKeysRef.current.has(lexKey)) return;
    tappedLexKeysRef.current.add(lexKey);
    setSessionStats((prev) => {
      const base = prev.clipId === clipId ? prev : { clipId, taps: 0, replays: 0 };
      const next = { ...base, taps: tappedLexKeysRef.current.size };
      sessionStatsRef.current = next;
      return next;
    });
  }, []);

  const recordReplay = useCallback((clipId: string | undefined) => {
    if (!clipId) return;
    setSessionStats((prev) => {
      const base = prev.clipId === clipId ? prev : { clipId, taps: tappedLexKeysRef.current.size, replays: 0 };
      const next = { ...base, replays: base.replays + 1 };
      sessionStatsRef.current = next;
      return next;
    });
  }, []);

  const liveAttemptFor = useCallback(
    (card: FeedCard | undefined, currentClip: WatchClipV3 | "failed" | undefined) => {
      if (!card || !currentClip || currentClip === "failed" || committedClipIdRef.current === card.clipId) {
        return null;
      }
      const uniqueWords = clipUniqueWordCount(currentClip);
      const activeStats =
        sessionStats.clipId === card.clipId ? sessionStats : { clipId: card.clipId, taps: 0, replays: 0 };
      return {
        clipId: card.clipId,
        band: card.band,
        uniqueWords,
        taps: activeStats.taps,
        replays: activeStats.replays,
      };
    },
    [sessionStats],
  );

  const nudgeFor = useCallback(
    (card: FeedCard | undefined, currentClip: WatchClipV3 | "failed" | undefined, speed: number) =>
      evaluateLiveTunerNudge(laneState, liveAttemptFor(card, currentClip), earBand, speed),
    [earBand, laneState, liveAttemptFor],
  );

  const actOnNudge = useCallback(
    (
      action: "accept" | "dismiss",
      nudge: TunerNudge,
      card: FeedCard | undefined,
      currentClip: WatchClipV3 | "failed" | undefined,
      speed: number,
    ) => {
      const liveAttempt = liveAttemptFor(card, currentClip);
      const wasCommittedOnly = evaluateTunerNudge(laneState, earBand, speed) !== null;
      const shouldCommitLive = !wasCommittedOnly && liveAttempt !== null && card !== undefined;
      if (shouldCommitLive && card) {
        committedClipIdRef.current = card.clipId;
      }
      setStore((prev) => {
        const currentLane = prev.lanes[lane];
        const withLive = shouldCommitLive && liveAttempt ? appendClipAttempt(currentLane, liveAttempt) : currentLane;
        const updatedLane = applyNudgeAction(withLive, action, nudge, earBand);
        const next = { ...prev, lanes: { ...prev.lanes, [lane]: updatedLane } };
        saveTunerStore(next);
        return next;
      });
    },
    [earBand, lane, laneState, liveAttemptFor],
  );

  return {
    tunedBand,
    adaptiveDirection,
    recordWordTap,
    recordReplay,
    commitClip,
    resetClip,
    nudgeFor,
    actOnNudge,
  };
}
