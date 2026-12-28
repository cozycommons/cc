import type { EventKind, Line, LineSource, LineState } from "../contracts/levels.ts";
import { TOP_CHECKED } from "./check.ts";
import { addDays, daysBetween } from "./days.ts";

export interface LevelEvent {
  line: Line;
  kind: EventKind;
  /** The line's level when it happened, or after it for `moved`. */
  level: number;
  item: string;
  hit: boolean;
  day: string;
}

const MOVES_A_WEEK = 3;
const WEEK = 7;
export const ANSWER_WITHIN_MS = 4_000;

export type Decision =
  | { move: "none"; revisit: string[] }
  | { move: "now"; level: number; source: LineSource }
  | { move: "tomorrow"; level: number }
  | { move: "mix" };

const stay = (revisit: string[] = []): Decision => ({ move: "none", revisit });
const inWeek = (event: LevelEvent, day: string) => daysBetween(event.day, day) < WEEK;

/** Three good answers to "What did they say back?" are worth one Ear reach hit. */
function withSaidBack(events: readonly LevelEvent[]): LevelEvent[] {
  let right = 0;
  return events.flatMap((event) => {
    if (event.kind !== "said_back") return [event];
    if (!event.hit) return [];
    right += 1;
    return right % 3 === 0 ? [{ ...event, kind: "reach" as const }] : [];
  });
}

const tappedTwice = (events: readonly LevelEvent[], kind: "too_easy" | "too_hard", day: string) =>
  events.filter((event) => event.kind === kind && daysBetween(event.day, day) <= 1).length >= 2;

/**
 * What one line does after today's answers. `events` are the line's own, oldest first.
 * Only answers given at this level, since it last moved, count.
 */
export function decide(events: readonly LevelEvent[], level: number, day: string): Decision {
  const lastMove = events.findLastIndex(({ kind }) => kind === "moved" || kind === "mixed");
  const since = withSaidBack(events.slice(lastMove + 1).filter((event) => event.level === level));
  const reaches = since.filter(({ kind }) => kind === "reach").slice(-4).filter(({ hit }) => hit);
  const misses = since.filter(({ kind }) => kind === "floor").slice(-3).filter(({ hit }) => !hit);
  const up = reaches.length >= 3 && new Set(reaches.map((event) => event.day)).size >= 3;
  const down = misses.length >= 2;

  const [easy, hard] = [tappedTwice(since, "too_easy", day), tappedTwice(since, "too_hard", day)];
  const asked = easy === hard ? 0 : easy ? 1 : -1;
  const caughtSince = (miss: LevelEvent) => since.slice(since.indexOf(miss)).some(({ item, hit }) => hit && item === miss.item);
  if (!asked && up && down) return stay(misses.filter((miss) => !caughtSince(miss)).map(({ item }) => item));
  const step = asked || (up ? 1 : 0) - (down ? 1 : 0);
  const next = Math.max(0, Math.min(TOP_CHECKED, level + step));
  if (next === level) return stay();

  if (events.some((event) => event.kind === "mixed" && inWeek(event, day))) return stay();
  if (events.filter((event) => event.kind === "moved" && inWeek(event, day)).length >= MOVES_A_WEEK) return { move: "mix" };
  return asked ? { move: "now", level: next, source: "told" } : { move: "tomorrow", level: next };
}

export const isDue = ({ next_level, next_day }: Pick<LineState, "next_level" | "next_day">, day: string) =>
  next_level !== null && next_day !== null && next_day <= day;

export type AskKind = "reach" | "floor";

export interface Ask {
  line: Line;
  kind: AskKind;
  /** The level of the item. */
  level: number;
  from: number;
  revisit: string[];
}

/**
 * The items to slip into practice today, one of each on each line in use. Practice is at `level + 1`,
 * so a reach item is one above that and a floor item one below. At the bottom, the floor is level 1 itself.
 * After the first week it is one of each a week, unless the levels are being mixed.
 */
export function asksFor(lines: Record<Line, LineState>, day: string, since: string, inUse: readonly Line[]): Ask[] {
  const early = since !== "" && daysBetween(since, day) < WEEK;
  return inUse.flatMap((line) => {
    const { level, reach_day, floor_day, revisit, mixed_until } = lines[line];
    const gap = early || (mixed_until !== null && day <= mixed_until) ? 1 : WEEK;
    const due = (last: string | null) => last === null || daysBetween(last, day) >= gap;
    const reach: Ask = { line, kind: "reach", level: Math.min(TOP_CHECKED + 1, level + 2), from: level, revisit: [] };
    const floor: Ask = { line, kind: "floor", level: Math.max(1, level), from: level, revisit };
    return [...(due(reach_day) ? [reach] : []), ...(due(floor_day) ? [floor] : [])];
  });
}

export const mixedUntil = (day: string) => addDays(day, WEEK - 1);
