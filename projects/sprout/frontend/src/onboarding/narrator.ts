import { useCallback, useEffect, useRef } from "react";
import { greeting } from "../critters/Bubble";
import type { StarterLanguage } from "../languages";
import { speakEnglish, speakPhrase, stopSpeaking } from "../speech";
import { sayLine, type SpokenLine } from "../spokenLines";

export interface Voice {
  signal: AbortSignal;
  english: (text: string) => Promise<void>;
  /** The check plays its clips at normal speed. `other` is a second voice. */
  chinese: (line: SpokenLine, other?: boolean) => Promise<void>;
  /** Each language button says hello in its own language. */
  hello: (lane: StarterLanguage) => Promise<void>;
  wait: (ms: number) => Promise<void>;
}

export interface Narrator {
  /** Runs one script. A new script, or leaving the screen, stops the one before it at once. */
  tell: (script: (voice: Voice) => Promise<void>) => void;
  hush: () => void;
}

const NORMAL_SPEED = 1;

export function useNarrator(lane: StarterLanguage): Narrator {
  const live = useRef<AbortController | null>(null);
  const hush = useCallback(() => {
    live.current?.abort();
    live.current = null;
    stopSpeaking();
  }, []);
  const tell = useCallback(
    (script: (voice: Voice) => Promise<void>) => {
      hush();
      const controller = new AbortController();
      const { signal } = controller;
      live.current = controller;
      const step = async (run: () => Promise<void>) => {
        signal.throwIfAborted();
        await run();
        signal.throwIfAborted();
      };
      script({
        signal,
        english: (text) => step(() => speakEnglish(text)),
        chinese: (line, other = false) => step(() => sayLine(line, lane, { rate: NORMAL_SPEED, other })),
        hello: (own) => step(() => speakPhrase(greeting(own).text, own, NORMAL_SPEED)),
        wait: (ms) => step(() => new Promise((resolve) => setTimeout(resolve, ms))),
      }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    },
    [hush, lane],
  );
  useEffect(() => hush, [hush]);
  return { tell, hush };
}
