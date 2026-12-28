import { syllablesOf as spacedSyllables, type Syllable } from "../words/syllables";
import type { Line, StoryLane } from "./types";

/** Each line has a name within its lesson, and the two together name its recording. */
export const linesOf = (lessonId: string) =>
  (name: string, text: string, reading: string, english: string): Line => ({ id: `${lessonId}-${name}`, text, reading, english });

const MARK = "[\\u0300\\u0301\\u0304\\u030c\\u0308]*";
const PINYIN = new RegExp(
  `(?:[zcs]h|[bpmfdtnlgkhjqxrzcsyw])?(?:[aeiou]${MARK})+(?:ng(?![aeiou])|n(?![aeiou])|r(?![aeiou]))?`,
  "gu",
);

/** The lesson script writes a Mandarin word as one piece, such as "shuǐjiǎo". This puts a space between its syllables. */
export function spacedPinyin(reading: string): string {
  return reading
    .normalize("NFD")
    .toLowerCase()
    .split(/[^a-z\u0300-\u036f]+/u)
    .flatMap((word) => word.match(PINYIN) ?? [])
    .join(" ")
    .normalize("NFC");
}

/** One reading and tone for each character, or null when the two do not line up. */
export function syllablesOf(lane: StoryLane, { text, reading }: Line): Syllable[] | null {
  return spacedSyllables(lane, text, lane === "mandarin" ? spacedPinyin(reading) : reading);
}
