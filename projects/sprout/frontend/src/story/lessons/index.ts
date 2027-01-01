import type { Lesson } from "../types";
import { captainObvious } from "./captainObvious";
import { dadIsWrong } from "./dadIsWrong";
import { oneWord } from "./oneWord";
import { phoneHiding } from "./phoneHiding";
import { twoWords } from "./twoWords";
import { waiter } from "./waiter";

/** In the order of the lesson script. */
export const lessons: readonly Lesson[] = [oneWord, captainObvious, phoneHiding, dadIsWrong, twoWords, waiter];

export function lessonOf(id: string): Lesson {
  const lesson = lessons.find((entry) => entry.id === id);
  if (!lesson) throw new Error(`No story called ${id}`);
  return lesson;
}
