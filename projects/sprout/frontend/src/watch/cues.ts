import { hanOf, type LexEntry, type WatchLineV3, type WatchWordV3 } from "../../../src/contracts/watch.ts";

export interface Cue {
  line: number;
  word: number;
}

export const startCue: Cue = { line: 0, word: -1 };

const lastStarted = (items: readonly { startMs: number }[], ms: number) =>
  items.findLastIndex((item) => item.startMs <= ms);

export function cueAt(lines: readonly WatchLineV3[], ms: number): Cue {
  const line = Math.max(0, lastStarted(lines, ms));
  return { line, word: lastStarted(lines[line].words, ms) };
}

export function resumeMs(active: WatchLineV3, tapped: WatchLineV3): number {
  return Math.min(active.startMs, tapped.startMs);
}

export function hasCharacters(word: WatchWordV3, entry: LexEntry): boolean {
  return Array.from(hanOf(word.text)).length > 1 && entry.chars.length > 0;
}

const TURN = 0.6;

export function pageAt(scrollTop: number, pageHeight: number, current: number): number {
  const position = Math.max(0, scrollTop) / pageHeight;
  const above = Math.floor(position);
  const incoming = position - above;
  if (incoming >= TURN) return above + 1;
  if (incoming <= 1 - TURN) return above;
  return Math.min(Math.max(current, above), above + 1);
}
