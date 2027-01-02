import { useEffect, useRef, useState } from "react";
import { sound, unlockSound } from "../../commons/web/src/sprint/sound.js";
import { planStart, runStart } from "../../commons/web/src/sprint/starter.js";
import type { Rep } from "../src/app.ts";
import { type Distance, type Goal, MAX_REST, clock, fastestPossible, seconds } from "../src/sprints.ts";
import { change } from "./store.ts";

export interface Plan { distance: Distance; goal: Goal; reps: number; rest: number; cue?: string }
export type Phase = "off" | "ready" | "marks" | "set" | "go" | "rest" | "paused" | "done";
const WALK = 15; // seconds to reach the line before the first start
const LINE_CALL = 10; // seconds of rest left when the runner is called back to the line

export function useAwake(running: boolean) {
  useEffect(() => {
    if (!running) return undefined;
    let lock: WakeLockSentinel | undefined;
    let over = false;
    const hold = () => {
      if (document.hidden) return;
      navigator.wakeLock?.request("screen").then((held) => { if (over) void held.release(); else lock = held; }).catch(() => undefined);
    };
    hold(); // The phone drops the lock when the page is hidden, so ask again on return.
    document.addEventListener("visibilitychange", hold);
    return () => { over = true; document.removeEventListener("visibilitychange", hold); void lock?.release(); };
  }, [running]);
}

export function useSession(bestFor: (distance: number) => number | undefined) {
  const [plan, setPlan] = useState<Plan>();
  const [phase, setPhase] = useState<Phase>("off");
  const [reps, setReps] = useState<Rep[]>([]);
  const [gunAt, setGunAt] = useState(0);
  const [restUntil, setRestUntil] = useState(0);
  const [beaten, setBeaten] = useState(false);
  const [problem, setProblem] = useState("");
  const cancel = useRef<() => void>(undefined);
  const attempt = useRef(0);
  const id = useRef({ session: "", started: "", next: 1 });
  const running = !["off", "done"].includes(phase);

  const start = (ready: number) => {
    cancel.current = runStart(planStart({ ready, hold: "race" }), sound, (next, at) => {
      if (next === "go") setGunAt(at ?? performance.now());
      setPhase(next);
    });
  };

  // `settle` is the pause after a warm-up, in seconds.
  const begin = async (next: Plan, settle = 0) => {
    const mine = ++attempt.current;
    setProblem("");
    const heard = await unlockSound();
    if (mine !== attempt.current) return;
    if (!heard) { setProblem("Sound is blocked. Allow sound for this page, then try again."); return; }
    id.current = { session: crypto.randomUUID(), started: new Date().toISOString(), next: 1 };
    setPlan(next);
    setReps([]);
    setBeaten(false);
    if (!settle) { start(WALK); return; }
    sound.say("Warm-up done. Keep moving gently.");
    setRestUntil(Date.now() + settle * 1000);
    setPhase("rest");
  };

  const finish = () => {
    attempt.current++;
    cancel.current?.();
    setPhase(reps.length ? "done" : "off");
  };

  const stop = () => {
    const ms = Math.round(performance.now() - gunAt);
    if (!plan || phase !== "go" || ms < fastestPossible(plan.distance)) return;
    const { session, started, next } = id.current;
    const rep: Rep = { session_id: session, n: next, distance: plan.distance, goal: plan.goal, started_at: started, ms };
    const best = Math.min(bestFor(plan.distance) ?? Infinity, ...reps.map((other) => other.ms));
    const better = ms < best;
    id.current.next++;
    setBeaten(better && best < Infinity);
    setReps([...reps, rep]);
    void change({ save: rep });
    const last = next >= plan.reps;
    sound.say(`${seconds(ms)}. ${better && best < Infinity ? "New best! " : ""}${last ? "All done. Walk it off." : `Rest ${clock(plan.rest).replace(":00", " minutes").replace(":", " ")}.`}`);
    if (last) { setPhase("done"); return; }
    setRestUntil(Date.now() + plan.rest * 1000);
    setPhase("rest");
  };

  const drop = (n: number) => {
    const gone = reps.find((rep) => rep.n === n);
    if (!gone) return;
    setReps(reps.filter((rep) => rep !== gone));
    void change({ remove: { session_id: gone.session_id, n } });
  };

  // The end of the rest is a time of day, so a locked phone comes back to the right number.
  useEffect(() => {
    if (phase !== "rest") return undefined;
    let called = false;
    const timer = setInterval(() => {
      const left = (restUntil - Date.now()) / 1000;
      if (left <= LINE_CALL && left > 0 && !called) { called = true; sound.say(`Ten seconds. To the line. ${plan?.cue ?? ""}`); }
      if (left > 0) return;
      clearInterval(timer);
      if (document.hidden) setPhase("paused"); else start(0);
    }, 200);
    return () => clearInterval(timer);
  }, [phase, restUntil]);

  // Phones pause timers in the background, which would fire the gun at the wrong time.
  useEffect(() => {
    if (!["ready", "marks", "set"].includes(phase)) return undefined;
    const hide = () => { if (document.hidden) { cancel.current?.(); setPhase("paused"); } };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [phase]);

  useAwake(running);
  useEffect(() => () => { attempt.current++; cancel.current?.(); }, []);

  return {
    plan, phase, reps, sessionId: id.current.session, gunAt, restUntil, beaten, problem, running, begin, stop, drop, finish,
    close: () => setPhase("off"),
    resume: async () => { if (await unlockSound()) start(LINE_CALL); },
    goNow: () => start(LINE_CALL),
    more: () => setRestUntil((until) => Math.min(until + 60_000, Date.now() + MAX_REST * 1000)),
  };
}
