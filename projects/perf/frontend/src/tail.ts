import { useCallback, useEffect, useMemo, useState } from "react";
import type { Shown } from "./types";

export type TailState = "connecting" | "live" | "paused" | "hidden" | "waiting";
export interface Seen { key: string; receivedAt: number; event: Shown }

const FIRST_WAIT_MS = 2_000;
const LONGEST_WAIT_MS = 60_000;
const MOST_EVENTS = 200;
/** The server hangs up after an hour to check access again. */
const CONNECT_AGAIN = 4000;

const keyOf = (event: Shown) => [event.at, event.trace, event.stage, event.outcome, event.route, event.request_id, event.duration_ms].join("|");

export function merge(before: Seen[], events: Shown[], receivedAt: number): Seen[] {
  const known = new Set(before.map(({ key }) => key));
  const fresh = events.map((event) => ({ key: keyOf(event), receivedAt, event })).filter(({ key }) => !known.has(key) && known.add(key));
  return [...fresh, ...before].sort((a, b) => b.event.at.localeCompare(a.event.at)).slice(0, MOST_EVENTS);
}

/** A socket that is open only while someone looks at the page and has not paused it. */
export function createTail(address: string, onEvents: (events: Shown[]) => void, onState: (state: TailState) => void) {
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wait = FIRST_WAIT_MS;
  let paused = false;
  let stopped = false;

  const drop = () => {
    clearTimeout(timer);
    timer = undefined;
    const old = socket;
    socket = null;
    old?.close();
  };
  function open() {
    timer = undefined;
    const mine = new WebSocket(address);
    socket = mine;
    onState("connecting");
    mine.onopen = () => { if (socket === mine) { wait = FIRST_WAIT_MS; onState("live"); } };
    mine.onmessage = ({ data }) => {
      if (socket !== mine) return;
      const message = JSON.parse(data);
      if (message.type === "events") onEvents(message.events);
    };
    mine.onclose = ({ code }) => {
      if (socket !== mine) return;
      socket = null;
      onState("waiting");
      timer = setTimeout(open, code === CONNECT_AGAIN ? 0 : wait);
      wait = Math.min(LONGEST_WAIT_MS, wait * 2);
    };
  }
  function sync() {
    if (stopped) return;
    if (paused || document.hidden) {
      drop();
      onState(paused ? "paused" : "hidden");
    } else if (!socket && timer === undefined) open();
  }

  document.addEventListener("visibilitychange", sync);
  sync();
  return {
    pause(next: boolean) { paused = next; sync(); },
    stop() {
      stopped = true;
      document.removeEventListener("visibilitychange", sync);
      drop();
    },
  };
}

export function useTail() {
  const [state, setState] = useState<TailState>("connecting");
  const [seen, setSeen] = useState<Seen[]>([]);
  const [paused, setPaused] = useState(false);
  const add = useCallback((events: Shown[], receivedAt = Date.now()) => setSeen((before) => merge(before, events, receivedAt)), []);
  const [tail, setTail] = useState<ReturnType<typeof createTail> | null>(null);
  useEffect(() => {
    const made = createTail(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/perf/tail`, add, setState);
    setTail(made);
    return () => made.stop();
  }, [add]);
  const toggle = useCallback(() => setPaused((before) => !before), []);
  useEffect(() => tail?.pause(paused), [tail, paused]);
  return useMemo(() => ({ state, seen, paused, toggle, add }), [state, seen, paused, toggle, add]);
}
export type Tail = ReturnType<typeof useTail>;
