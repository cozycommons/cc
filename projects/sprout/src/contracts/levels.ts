import { z } from "zod";
import { TableDay } from "./table.ts";
import { Lane } from "./watch.ts";

/** Four separate lines. The level a learner sees is Mouth, and Eyes never holds anything back. */
export const Line = z.enum(["ear", "mouth", "tune", "eyes"]);
export type Line = z.infer<typeof Line>;
export const lineIds = Line.options;

export const LineSource = z.enum(["measured", "told", "unknown"]).describe(
  "measured: Sprout heard or saw it. told: the learner or a grown-up said so. unknown: the level is only a place to start.",
);
export type LineSource = z.infer<typeof LineSource>;

export const LineNote = z.enum([
  "",
  "converted",
  "skipped",
  "no_sound",
  "no_microphone",
  "heard_only",
  "silent",
  "timed_out",
  "stopped",
  "too_young",
  "practice",
  "asked",
  "coach",
]);
export type LineNote = z.infer<typeof LineNote>;

export const TOP_LEVEL = 6;
const Level = z.int().min(0).max(TOP_LEVEL);

export const LineResult = z
  .strictObject({ level: Level, source: LineSource, note: LineNote })
  .refine(({ level }) => level < TOP_LEVEL, "Only real people can show level 6");
export type LineResult = z.infer<typeof LineResult>;

export const Player = z.enum(["adult", "child", "several"]);
export type Player = z.infer<typeof Player>;
export const Background = z.enum(["a_lot", "a_little", "none", "unasked"]);
export type Background = z.infer<typeof Background>;

export const CheckInput = z.strictObject({
  lane: Lane,
  day: TableDay,
  player: Player,
  background: Background,
  speaks_other: z.boolean(),
  lines: z.strictObject({ ear: LineResult, mouth: LineResult, tune: LineResult, eyes: LineResult }),
});
export type CheckInput = z.infer<typeof CheckInput>;

/** What practice reports. The app writes `moved` and `mixed` itself. */
export const PracticeKind = z.enum(["reach", "floor", "said_back", "too_easy", "too_hard"]);
export type PracticeKind = z.infer<typeof PracticeKind>;
export type EventKind = PracticeKind | "moved" | "mixed";

export const LevelEventInput = z.strictObject({
  lane: Lane,
  line: Line,
  kind: PracticeKind,
  from: Level.describe("The line's level when the item was picked. An item picked for another level does not count."),
  item: z.string().max(80).default(""),
  hit: z.boolean().default(true),
  day: TableDay,
});
export type LevelEventInput = z.input<typeof LevelEventInput>;

export const SettleInput = z.strictObject({ day: TableDay });

export interface LineState extends LineResult {
  /** The learner's day when the level last changed. Empty for a level carried over from the old check. */
  changed_day: string;
  /** A move that starts on `next_day`. */
  next_level: number | null;
  next_day: string | null;
  /** The last day this line was given an item from above, and from below. */
  reach_day: string | null;
  floor_day: string | null;
  /** Items to bring back because the learner is patchy. */
  revisit: string[];
  /** Until this day, items from both levels are mixed half and half. */
  mixed_until: string | null;
}

export interface LaneLevels {
  lines: Record<Line, LineState>;
  check: { player: Player; background: Background; speaks_other: boolean; day: string } | null;
}
export type LevelsByLane = Record<string, LaneLevels>;
