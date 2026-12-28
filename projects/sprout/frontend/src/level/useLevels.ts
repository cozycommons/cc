import { createContext, useContext } from "react";
import type { LaneLevels, LevelEventInput } from "../../../src/contracts/levels.ts";
import { dayOf } from "../../../src/levels/days.ts";
import { newWordsWait, planOf, shownMouth, type Plan } from "../../../src/levels/start.ts";

export type LevelReport = Pick<LevelEventInput, "line" | "kind" | "item" | "hit">;

export interface LevelsNow {
  /** Null when nothing is known about this language, and then nothing changes for the learner. */
  levels: LaneLevels | null;
  plan: Plan | null;
  /** Stops at this level and below are already known. Null when nobody has shown one. */
  shownMouth: number | null;
  /** New words wait, and old ones come back instead. */
  newWordsWait: boolean;
  day: string;
  /** Sent quietly. A report that is lost is not worth stopping practice for. */
  report: (event: LevelReport) => Promise<void>;
}

export function levelsNow(levels: LaneLevels | null, report: LevelsNow["report"], day = dayOf(new Date())): LevelsNow {
  return {
    levels,
    plan: levels && planOf(levels.lines, levels.check),
    shownMouth: shownMouth(levels?.lines ?? null),
    newWordsWait: levels !== null && newWordsWait(levels.lines, day),
    day,
    report,
  };
}

const LevelsContext = createContext<LevelsNow>(levelsNow(null, async () => {}));
export const LevelsProvider = LevelsContext.Provider;
export const useLevels = () => useContext(LevelsContext);

/** For "What did they say back?" in a lesson. Three right answers are worth one step of listening. */
export function useSaidBack(): (item: string, right: boolean) => void {
  const { report } = useLevels();
  return (item, right) => void report({ line: "ear", kind: "said_back", item, hit: right });
}
