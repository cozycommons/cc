import type { ContourScore, ToneCoachResult } from "../../../src/contracts/speech.ts";

export const ARM_MS = 300;
export const PROMPT_TAIL_MS = 120;
export const PREROLL_MS = 400;
export const PASS_MS = 1_200;
export const NOT_HEARD_RETRY_MS = 1_500;
export const MISTAKES_RETRY_MS = 6_000;
export const AUTO_RETRIES = 3;
const LONGEST_TURN_MS = 11_500;

export interface TurnOutcome {
  result: ToneCoachResult;
  contour: ContourScore;
  passed: boolean;
}

export type Phase =
  | "prime"
  | "listen"
  | "arm"
  | "speak"
  | "checking"
  | "pass"
  | "retry"
  | "quiet"
  | "interrupted"
  | "done";

export interface LoopState {
  phase: Phase;
  turnId: string | null;
  recall: boolean;
  revealed: boolean;
  micBlocked: boolean;
  misses: number;
  held: boolean;
  outcome: TurnOutcome | null;
}

export type LoopEvent =
  | { type: "ready"; turnId: string }
  | { type: "blocked" }
  | { type: "promptEnded"; turnId: string }
  | { type: "armed"; turnId: string }
  | { type: "spoke"; turnId: string }
  | { type: "notHeard"; turnId: string }
  | { type: "scored"; turnId: string; outcome: TurnOutcome }
  | { type: "again"; turnId: string }
  | { type: "advance" }
  | { type: "hold" }
  | { type: "reveal" }
  | { type: "cannotSpeak" }
  | { type: "interrupted" };

export function newLoop(recall = false): LoopState {
  return {
    phase: "prime",
    turnId: null,
    recall,
    revealed: false,
    micBlocked: false,
    misses: 0,
    held: false,
    outcome: null,
  };
}

const startTurn = (state: LoopState, turnId: string): LoopState => ({
  ...state,
  phase: "listen",
  turnId,
  micBlocked: false,
  held: false,
  outcome: null,
});

const canOpenMic = (phase: Phase) => ["prime", "quiet", "interrupted", "retry", "pass"].includes(phase);

export function loopReducer(state: LoopState, event: LoopEvent): LoopState {
  const { phase } = state;
  if (phase === "done") return state;
  switch (event.type) {
    case "ready":
      return canOpenMic(phase) ? startTurn(state, event.turnId) : state;
    case "again":
      return phase === "retry" || phase === "pass" ? startTurn(state, event.turnId) : state;
    case "blocked":
      return canOpenMic(phase) ? { ...state, phase: "prime", micBlocked: true, outcome: null } : state;
    case "reveal":
      return { ...state, revealed: true };
    case "hold":
      return phase === "pass" || phase === "retry" ? { ...state, held: true } : state;
    case "cannotSpeak":
      return { ...state, phase: "quiet", turnId: null, outcome: null };
    case "interrupted":
      return phase === "listen" || phase === "arm" || phase === "speak" || (phase === "retry" && !state.held)
        ? { ...state, phase: "interrupted", turnId: null }
        : state;
    case "advance":
      return phase === "pass" ? { ...state, phase: "done", turnId: null } : state;
  }
  if (event.turnId !== state.turnId) return state;
  switch (event.type) {
    case "promptEnded":
      return phase === "listen" ? { ...state, phase: "arm" } : state;
    case "armed":
      return phase === "arm" ? { ...state, phase: "speak" } : state;
    case "spoke":
      return phase === "speak" ? { ...state, phase: "checking" } : state;
    case "notHeard":
      return phase === "speak" || phase === "checking" ? { ...state, phase: "retry", misses: state.misses + 1 } : state;
    case "scored":
      if (phase !== "checking" || event.outcome.result.turnId !== state.turnId) return state;
      return event.outcome.passed
        ? { ...state, phase: "pass", misses: 0, outcome: event.outcome }
        : { ...state, phase: "retry", misses: state.misses + 1, outcome: event.outcome };
  }
}

export function answerVisible(state: LoopState): boolean {
  return !state.recall || state.revealed || state.phase === "pass" || state.phase === "done";
}

export type Timed = { afterMs: number; next: "armed" | "advance" | "again" };

export function nextTimer(state: LoopState): Timed | null {
  if (state.phase === "arm") return { afterMs: ARM_MS, next: "armed" };
  if (state.held) return null;
  if (state.phase === "pass" && state.outcome) {
    const { amber, red } = state.outcome.result;
    return amber + red === 0 ? { afterMs: PASS_MS, next: "advance" } : null;
  }
  if (state.phase === "retry" && state.misses < AUTO_RETRIES) {
    return { afterMs: state.outcome ? MISTAKES_RETRY_MS : NOT_HEARD_RETRY_MS, next: "again" };
  }
  return null;
}

export function longestTurnMs(nativeMs: number): number {
  return Math.min(LONGEST_TURN_MS, 3 * nativeMs + 3_000);
}

export function captureFrom(nowSec: number, promptEndSec: number | null): number {
  const preroll = nowSec - PREROLL_MS / 1000;
  return promptEndSec === null ? preroll : Math.max(preroll, promptEndSec + PROMPT_TAIL_MS / 1000);
}
