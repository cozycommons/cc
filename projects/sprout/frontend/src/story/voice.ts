import { useCallback, useEffect, useRef, useState } from "react";
import { playPhraseAudio, stopSpeaking } from "../speech";
import type { Line, StoryLane } from "./types";

const FAST = 1.15;
const GAP_MS = 220;
/** A device with no voice for this language never says it has finished. */
const LONGEST_MS = 9_000;

export interface Voice {
  /** The text being spoken now. */
  speaking: string | null;
  /** Says the lines one after another. Resolves false when something else cut in. */
  say: (lines: readonly Line[], fast?: boolean) => Promise<boolean>;
  stop: () => void;
}

/** Every story line is spoken through Sprout's own speech path. None has a recording yet. */
export function useVoice(lane: StoryLane): Voice {
  const [speaking, setSpeaking] = useState<string | null>(null);
  const run = useRef(0);

  const stop = useCallback(() => {
    run.current += 1;
    stopSpeaking();
    setSpeaking(null);
  }, []);

  const say = useCallback(
    async (lines: readonly Line[], fast = false) => {
      const mine = ++run.current;
      for (const [index, { text }] of lines.entries()) {
        if (index > 0) await new Promise((resolve) => setTimeout(resolve, fast ? 60 : GAP_MS));
        if (run.current !== mine) return false;
        setSpeaking(text);
        await Promise.race([
          playPhraseAudio(undefined, text, lane, fast ? FAST : undefined),
          new Promise((resolve) => setTimeout(resolve, LONGEST_MS)),
        ]);
        if (run.current !== mine) return false;
      }
      setSpeaking(null);
      return true;
    },
    [lane],
  );

  useEffect(() => stop, [stop]);
  return { speaking, say, stop };
}
