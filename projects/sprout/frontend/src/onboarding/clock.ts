import { useEffect, useRef, useState } from "react";
import { CHECK_MS, type Part, PART_MS } from "../../../src/levels/check.ts";

export interface Clock {
  /** Milliseconds since the first tap, while the page was on screen. */
  now: () => number;
}

const TICK_MS = 250;

/** Counts only while the page is visible, so a phone call does not use up the check. */
export function useClock(running: boolean, onUp: () => void): Clock {
  const spent = useRef(0);
  const up = useRef(onUp);
  up.current = onUp;
  const [clock] = useState<Clock>(() => ({ now: () => spent.current }));
  useEffect(() => {
    if (!running) return;
    let last = performance.now();
    const timer = setInterval(() => {
      const at = performance.now();
      // A sleeping page wakes with one late tick.
      if (document.visibilityState === "visible") spent.current += Math.min(at - last, TICK_MS * 4);
      last = at;
      if (spent.current >= CHECK_MS) up.current();
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [running]);
  return clock;
}

/** Whether a part has used its time and starts nothing new. */
export function usePartTime(part: Part, clock: Clock): () => boolean {
  const [start] = useState(clock.now);
  return () => clock.now() - start >= PART_MS[part];
}

/** Calls back after a stretch with no answer. Each new `key` starts it again. */
export function useIdle(waiting: boolean, ms: number, key: unknown, onIdle: () => void) {
  const call = useRef(onIdle);
  call.current = onIdle;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => call.current(), ms);
    return () => clearTimeout(timer);
  }, [waiting, ms, key]);
}
