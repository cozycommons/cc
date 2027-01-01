import type { JourneyMarks } from "../../../src/contracts/words.ts";
import type { LessonRecord, StoryProgress } from "./progress";

/**
 * Finished stories follow the learner in `journey_marks`, beside the road's own marks. The whole record is in the name:
 * `story-cantonese-one-word-20260302`, then `-said-20260303-0` once they have told us what people said back.
 * An older Sprout keeps these marks and shows nothing for them.
 */
const MARK = /^story-((?:cantonese|mandarin)-[a-z0-9-]+?)-(\d{8})(?:-([a-z]+)-(\d{8})-(\d))?$/;

const packed = (day: string) => day.replaceAll("-", "");
const dayIn = (digits: string) => `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6)}`;

function markOf(key: string, { done, reply, replyOn, waits = 0 }: LessonRecord): string | null {
  if (!done) return null;
  const answer = reply && replyOn ? `-${reply}-${packed(replyOn)}-${Math.min(waits, 9)}` : "";
  return `story-${key}-${packed(done)}${answer}`;
}

/** The later one: played last, then answered last. */
function isNewer(a: LessonRecord, b: LessonRecord): boolean {
  const order = [(a.done ?? "").localeCompare(b.done ?? ""), (a.replyOn ?? "").localeCompare(b.replyOn ?? ""), (a.waits ?? 0) - (b.waits ?? 0)];
  return (order.find((step) => step !== 0) ?? 0) > 0;
}

export function storyInMarks(marks: JourneyMarks): StoryProgress {
  const found: Record<string, LessonRecord> = {};
  for (const name of Object.keys(marks)) {
    const [, key, done, reply, replyOn, waits] = MARK.exec(name) ?? [];
    if (!key) continue;
    const record: LessonRecord = {
      done: dayIn(done),
      ...(reply ? { reply, replyOn: dayIn(replyOn), waits: Number(waits) || undefined } : {}),
    };
    if (!found[key] || isNewer(record, found[key])) found[key] = record;
  }
  return found;
}

/** The marks with this story's record in place of its old one. The same object when there is nothing to change. */
export function withStoryMark(marks: JourneyMarks, key: string, record: LessonRecord): JourneyMarks {
  const mark = markOf(key, record);
  if (!mark || marks[mark]) return marks;
  const rest = Object.entries(marks).filter(([name]) => MARK.exec(name)?.[1] !== key);
  return { ...Object.fromEntries(rest), [mark]: "known" };
}

export function mergeStory(device: StoryProgress, followed: StoryProgress): StoryProgress {
  const merged: Record<string, LessonRecord> = { ...device };
  for (const [key, record] of Object.entries(followed)) {
    const mine = device[key];
    if (!mine || isNewer(record, mine)) merged[key] = { ...record, ...(mine?.shelf ? { shelf: mine.shelf } : {}) };
  }
  return merged;
}
