import type { PictureId } from "../art/Picture";
import type { Lesson, StoryLane } from "../types";
import { captainObvious } from "./captainObvious";
import { dadIsWrong } from "./dadIsWrong";
import { oneWord } from "./oneWord";
import { phoneHiding } from "./phoneHiding";
import { twoWords } from "./twoWords";
import { waiter } from "./waiter";

/** In the order of the lesson script. */
export const lessons: readonly Lesson[] = [oneWord, captainObvious, phoneHiding, dadIsWrong, twoWords, waiter];

/** A level is named by what people do back. Learners see the name and a picture, never a number. */
export const levels: Record<Lesson["level"], { name: string; picture: PictureId }> = {
  1: { name: "They answer you", picture: "t-said-back" },
  2: { name: "They feed you", picture: "t-dumplings" },
};

/** The lessons in one language. A child's lessons come first for a child, and last for a grown-up. */
export function lessonsFor(lane: StoryLane, kids: boolean): Lesson[] {
  const mine = lessons.filter((lesson) => lesson.lanes.includes(lane));
  const first = (lesson: Lesson) => ((lesson.audience === "child") === kids ? 0 : 1);
  return [...mine].sort((a, b) => a.level - b.level || first(a) - first(b) || a.number - b.number);
}

export const lessonKey = (lesson: Lesson, lane: StoryLane) => `${lane}-${lesson.id}`;
