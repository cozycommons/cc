import type { LaneType, MediaRef } from "../../../src/contracts/watch.ts";
import type { SavedLine } from "../../../src/contracts/words.ts";
import type { StudyItem } from "../words/session";

export interface CommuteTrack {
  id: string;
  kind: "word" | "sentence";
  lane: LaneType;
  text: string;
  reading: string;
  english: string;
  contextText?: string;
  contextEnglish?: string;
  due: boolean;
  audioRef: MediaRef;
}

function refKey(ref: MediaRef): string {
  return `${ref.label}/${ref.path}`;
}

export function buildCommuteQueue(
  items: readonly StudyItem[],
  lines: readonly SavedLine[],
  now = Date.now(),
): CommuteTrack[] {
  const seen = new Set<string>();
  const dueWords: CommuteTrack[] = [];
  const otherWords: CommuteTrack[] = [];

  const sortedItems = [...items]
    .filter((item) => item.saved?.clip_audio_ref != null)
    .sort((a, b) => a.card.due_at - b.card.due_at);

  for (const item of sortedItems) {
    const saved = item.saved;
    const audioRef = saved?.clip_audio_ref;
    if (!saved || !audioRef) continue;
    const key = refKey(audioRef);
    if (seen.has(key)) continue;
    seen.add(key);

    const due = item.card.due_at <= now;
    const track: CommuteTrack = {
      id: `word:${item.card.id}`,
      kind: "word",
      lane: item.lane,
      text: item.text,
      reading: item.reading,
      english: item.card.english,
      contextText: saved.line_text && saved.line_text !== item.text ? saved.line_text : undefined,
      contextEnglish: saved.line_english && saved.line_english !== item.card.english ? saved.line_english : undefined,
      due,
      audioRef,
    };
    if (due) dueWords.push(track);
    else otherWords.push(track);
  }

  const sentences: CommuteTrack[] = [];
  for (const line of lines) {
    const audioRef = line.clip_audio_ref;
    if (!audioRef) continue;
    const key = refKey(audioRef);
    if (seen.has(key)) continue;
    seen.add(key);

    sentences.push({
      id: `line:${line.clip_id}/${line.line_id}`,
      kind: "sentence",
      lane: line.lane,
      text: line.text,
      reading: "",
      english: line.english,
      due: false,
      audioRef,
    });
  }

  return [...dueWords, ...otherWords, ...sentences];
}
