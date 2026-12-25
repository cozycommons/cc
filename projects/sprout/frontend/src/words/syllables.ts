import { cantoneseReading, hanOf, type LaneType } from "../../../src/contracts/watch.ts";

export interface Syllable {
  char: string;
  reading: string;
  tone: number;
}

function mandarinTone(reading: string): number {
  const marks = reading.normalize("NFD");
  if (marks.includes("\u0304")) return 1;
  if (marks.includes("\u0301")) return 2;
  if (marks.includes("\u030c")) return 3;
  if (marks.includes("\u0300")) return 4;
  return 5;
}

export function syllablesOf(lane: LaneType, text: string, reading: string): Syllable[] | null {
  const chars = Array.from(hanOf(text));
  const parts = reading
    .toLowerCase()
    .split(/[^\p{L}\p{M}\d]+/u)
    .filter(Boolean);
  if (chars.length === 0 || chars.length !== parts.length) return null;
  if (lane === "cantonese" && !parts.every((part) => cantoneseReading.test(part))) return null;
  return chars.map((char, i) => ({
    char,
    reading: parts[i],
    tone: lane === "cantonese" ? Number(parts[i].slice(-1)) : mandarinTone(parts[i]),
  }));
}
