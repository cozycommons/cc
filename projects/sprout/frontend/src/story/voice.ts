import { useCallback, useEffect, useRef, useState } from "react";
import { stopSpeaking } from "../speech";
import { sayLine } from "../spokenLines";
import type { Line, StoryLane } from "./types";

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

/** Every story line plays its recording, or the device voice when there is none. */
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
      for (const [index, line] of lines.entries()) {
        if (index > 0) await new Promise((resolve) => setTimeout(resolve, fast ? 60 : GAP_MS));
        if (run.current !== mine) return false;
        setSpeaking(line.text);
        await Promise.race([
          sayLine(line, lane, { fast }),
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
