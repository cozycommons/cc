import type { LaneType } from "../../../src/contracts/watch.ts";
import type { KnownWord, SavedWord } from "../../../src/contracts/words.ts";
import { KNOWN_REPS } from "../../../src/fsrs";
import type { EarCard } from "../api";

export const SESSION_SIZE = 8;
export const MATCH_PAIRS = 4;

export interface StudyItem {
  card: EarCard;
  saved: SavedWord | null;
  lane: LaneType;
  text: string;
  reading: string;
  bridge: string;
}

export interface Turn {
  item: StudyItem;
  again: boolean;
}

export function studyItem(card: EarCard, saved: SavedWord | null, lane: LaneType): StudyItem {
  const canto = { lane: "cantonese" as const, text: card.canto_trad, reading: card.canto_jyutping };
  const mando = { lane: "mandarin" as const, text: card.mando_trad, reading: card.mando_pinyin };
  const [first, second] = (saved?.lane ?? lane) === "cantonese" ? [canto, mando] : [mando, canto];
  const shown = first.text ? first : second;
  const other = shown === first ? second : first;
  return {
    card,
    saved,
    ...shown,
    bridge: other.text ? `${other.text}${other.reading ? ` (${other.reading})` : ""}` : "",
  };
}

export function isKnown(item: StudyItem, known: readonly KnownWord[]): boolean {
  const { saved, card } = item;
  if (!saved) return card.reps >= KNOWN_REPS;
  return known.some((w) => w.lane === saved.lane && w.word === saved.word && w.reading === saved.reading);
}

export function dueSession(items: readonly StudyItem[], known: readonly KnownWord[], now: number): StudyItem[] {
  const tapped = known.filter((word) => word.source === "tap");
  return items
    .filter((item) => item.card.due_at <= now && !(item.saved && isKnown(item, tapped)))
    .sort((a, b) => a.card.due_at - b.card.due_at)
    .slice(0, SESSION_SIZE);
}

export function nextTurns(queue: readonly Turn[], passed: boolean): Turn[] {
  const [head, ...rest] = queue;
  return passed || head.again ? rest : [...rest, { item: head.item, again: true }];
}

export function matchSet(session: readonly StudyItem[], all: readonly StudyItem[]): StudyItem[] {
  const picked: StudyItem[] = [];
  for (const item of [...session, ...all]) {
    if (picked.length === MATCH_PAIRS) break;
    if (picked.some((p) => p.text === item.text || p.card.english === item.card.english)) continue;
    picked.push(item);
  }
  return picked;
}

export function shuffled<T>(items: readonly T[], seed: string): T[] {
  let state = 2166136261;
  for (const char of seed) state = Math.imul(state ^ char.codePointAt(0)!, 16777619) >>> 0;
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((state / 4294967296) * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
