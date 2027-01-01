import { cantoneseReading, hanOf, type LaneType } from "../../../src/contracts/watch.ts";
import { getLanguage, toneOfReading } from "../languages";

export interface Syllable {
  char: string;
  reading: string;
  tone: number;
}

export function syllablesOf(lane: LaneType, text: string, reading: string): Syllable[] | null {
  const chars = Array.from(hanOf(text));
  const parts = reading
    .toLowerCase()
    .split(/[^\p{L}\p{M}\d]+/u)
    .filter(Boolean);
  if (chars.length === 0 || chars.length !== parts.length) return null;
  if (getLanguage(lane).tones === 0) return null;
  if (getLanguage(lane).readingSystem === "jyutping" && !parts.every((part) => cantoneseReading.test(part))) return null;
  return chars.map((char, i) => ({
    char,
    reading: parts[i],
    tone: toneOfReading(lane, parts[i]),
  }));
}
