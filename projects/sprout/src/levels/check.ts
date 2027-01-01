import type { Background, LineNote, LineResult, Player } from "../contracts/levels.ts";

/** The check places people at level 5 at most. Only real people can show level 6. */
export const TOP_CHECKED = 5;
export const CHECK_MS = 240_000;
export const START_SPEAKING_MS = 6_000;
export const ASK_AGAIN_MS = 10_000;
export const MOST_SCENES = 4;

export type Part = "ear" | "mouth" | "tune" | "eyes";
/** A part starts nothing new after this long. The item on screen can still be answered. */
export const PART_MS: Record<Part, number> = { ear: 70_000, mouth: 71_000, tune: 50_000, eyes: 30_000 };

export interface Setup {
  player: Player;
  /** Under four, the check is skipped and everything starts at level 1. */
  tooYoung?: boolean;
  background: Background;
}

export interface Climb {
  at: number;
  top: number;
  best: number;
  step: 1 | -1 | null;
  asked: number;
  most: number;
  done: boolean;
}

const climbFrom = (at: number, top: number, most = Infinity): Climb => ({ at, top, best: 0, step: null, asked: 0, most, done: false });

/** Right goes up one and a miss goes down one, until the direction changes or there is nowhere to go. */
export function climb(state: Climb, right: boolean): Climb {
  if (state.done) return state;
  const step = right ? 1 : -1;
  const turned = state.step !== null && state.step !== step;
  const next = state.at + step;
  const asked = state.asked + 1;
  const done = turned || next < 1 || next > state.top || asked >= state.most;
  return { ...state, step, asked, best: right ? Math.max(state.best, state.at) : state.best, at: done ? state.at : next, done };
}

export function startEar({ player, background }: Pick<Setup, "player" | "background">): Climb {
  const child = player === "child";
  const at = child ? 1 : { a_lot: 3, a_little: 2, none: 1, unasked: 1 }[background];
  return climbFrom(at, child ? 3 : TOP_CHECKED);
}

/** `ear` is 0 when it was not checked, so nobody starts above the bottom on a guess. */
export function startMouth(player: Player, ear: number): Climb {
  return player === "child" ? climbFrom(1, 1) : climbFrom(ear >= 2 ? 2 : 1, TOP_CHECKED, MOST_SCENES);
}

export const mostPairs = (player: Player) => (player === "child" ? 2 : 3);
export const EYES_ITEMS = 5;

/** Tune and Eyes: in order, from the first, until a miss. */
export const inOrder = (top: number): Climb => climbFrom(1, top);

export type Face = "said" | "some" | "nothing";

export interface Turn {
  /** The learner began within `START_SPEAKING_MS`. */
  started: boolean;
  syllables: number;
  needed: number;
  face: Face;
}

/** Two witnesses: the phone counts, the learner says. When they disagree it is a miss, and the first week puts it right. */
export const sceneIsPassed = ({ started, syllables, needed, face }: Turn) => started && syllables >= needed && face === "said";

const measured = (level: number, note: LineNote = ""): LineResult => ({ level, source: "measured", note });
const told = (level: number, note: LineNote): LineResult => ({ level, source: "told", note });
const unknown = (note: LineNote, level = 0): LineResult => ({ level, source: "unknown", note });

/** Why a part ended before its own stop rule did. */
export type Cut = "timed_out" | "stopped" | "no_sound" | "no_microphone" | null;

/** Answers given before a cut stand. A part cut before any answer says nothing about the learner. */
function resultOf({ asked, best }: Climb, cut: Cut): LineResult {
  if (cut === "no_sound") return unknown("no_sound");
  return asked === 0 ? unknown(cut ?? "skipped") : measured(best, cut ?? "");
}

export const earResult = (state: Climb, cut: Cut = null): LineResult => resultOf(state, cut);

/** Someone who follows a lot and says nothing is shy or on a bus, not a beginner. They start at 1, which nobody measured. */
const QUIET_EAR = 3;
const quietStart = (ear: LineResult) => (ear.source === "measured" && ear.level >= QUIET_EAR ? 1 : 0);

export interface MouthEnd {
  player: Player;
  state: Climb;
  ear: LineResult;
  /** Nothing was said at the first scene. */
  silentAtFirst: boolean;
  cut?: Cut;
}

export function mouthResult({ player, state, ear, silentAtFirst, cut = null }: MouthEnd): LineResult {
  if (cut === "no_microphone") return state.best > 0 ? measured(state.best, "no_microphone") : unknown("no_microphone", quietStart(ear));
  if (state.asked === 0) return unknown(cut ?? "skipped", quietStart(ear));
  // The grown-up tapped the face and no microphone listened, so this is their word.
  if (player === "child") return told(state.best, "");
  if (state.best === 0 && silentAtFirst && quietStart(ear)) return unknown("silent", 1);
  return measured(state.best, cut ?? "");
}

/** Whether the pair was said back with two different tunes. `unasked` covers no microphone, a silent learner and children. */
export type Copied = "yes" | "no" | "unasked";

/** Copying can only pull a result of 2 or 3 down to 1, so nobody below that is asked. */
export const shouldCopy = (player: Player, heard: number) => player !== "child" && heard >= 2;

export function tuneResult(state: Climb, copied: Copied, cut: Cut = null): LineResult {
  const heard = resultOf(state, cut);
  if (heard.source !== "measured") return heard;
  if (copied === "no") return measured(Math.min(heard.level, 1), heard.note);
  return copied === "unasked" && heard.note === "" ? measured(heard.level, "heard_only") : heard;
}

/** "I don't read Chinese" is the learner's word, and it is enough. */
export const eyesResult = (state: Climb | "skipped", cut: Cut = null): LineResult =>
  state === "skipped" ? told(0, "skipped") : resultOf(state, cut);

export const notChecked = (note: LineNote): LineResult => unknown(note);
