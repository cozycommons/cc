import type { LaneLevels, Line } from "../../../src/contracts/levels.ts";
import { asksFor, type Ask } from "../../../src/levels/week.ts";
import type { StarterLanguage } from "../languages";
import { shuffled } from "../words/session";
import { bank, type BankLine } from "./bank";

/** Pairs that both the check and practice can ask, so step 3 is the highest this can show. */
export const TUNE_STEPS = 3;
const CHOICES = 3;

export interface Probe {
  ask: Ask;
  /** Names the item, so one that was missed can come back. */
  item: string;
  /** What is heard, said or read. Tune probes use the pair of their step. */
  line: BankLine | null;
  options: BankLine[];
}

export interface Can {
  /** The device has a voice for this language. */
  hear: boolean;
  /** The microphone is already allowed. Practice never asks for it. */
  speak: boolean;
}

export function linesInUse({ check, lines }: LaneLevels, can: Can): Line[] {
  const child = check?.player === "child";
  return [
    ...(can.hear ? (["ear", "tune"] as const) : []),
    ...(can.speak && !child ? (["mouth"] as const) : []),
    ...(!child && lines.eyes.source !== "unknown" && lines.eyes.note !== "skipped" ? (["eyes"] as const) : []),
  ];
}

const keyOf = (line: Line, text: string) => `${line}:${text}`.slice(0, 80);

function probeOf(ask: Ask, lane: StarterLanguage, seed: string): Probe | null {
  if (ask.line === "tune") {
    const step = Math.min(TUNE_STEPS, ask.level);
    if (ask.kind === "reach" && ask.from >= TUNE_STEPS) return null;
    return { ask, item: `tune:${step}`, line: null, options: [] };
  }
  const list = (ask.line === "eyes" ? bank[lane].characters : bank[lane].lines)[ask.level - 1] ?? [];
  const mixed = shuffled(list, `${seed} ${ask.line} ${ask.kind}`);
  const line = list.find(([text]) => ask.revisit.includes(keyOf(ask.line, text))) ?? mixed[0];
  if (!line) return null;
  const others = mixed.filter((other) => other !== line).slice(0, CHOICES - 1);
  return { ask, item: keyOf(ask.line, line[0]), line, options: ask.line === "mouth" ? [] : shuffled([line, ...others], `${seed} ${line[0]}`) };
}

/** The few items to slip into this piece of practice. The lines that have waited longest go first. */
export function probesFor(levels: LaneLevels, lane: StarterLanguage, day: string, can: Can, most: number): Probe[] {
  const { lines, check } = levels;
  const last = ({ line, kind }: Ask) => (kind === "reach" ? lines[line].reach_day : lines[line].floor_day) ?? "";
  return asksFor(lines, day, check?.day ?? "", linesInUse(levels, can))
    .map((ask, order) => ({ ask, order }))
    .sort((a, b) => last(a.ask).localeCompare(last(b.ask)) || a.order - b.order)
    .flatMap(({ ask }) => probeOf(ask, lane, `${day} ${lane}`) ?? [])
    .slice(0, most);
}
