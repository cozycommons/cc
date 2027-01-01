import { useEffect, useRef, useState } from "react";
import { lexKeyOf, type LexEntry, type WatchClipV3, type WatchLineV3, type WatchWordV3 } from "../../../src/contracts/watch.ts";
import type { SavedWord } from "../../../src/contracts/words.ts";
import { sproutApi } from "../api";
import { wordsApi } from "../clients/words";

export interface WordTarget {
  clip: WatchClipV3;
  line: WatchLineV3;
  word: WatchWordV3;
  entry: LexEntry;
}

const lineKey = (clipId: string, lineId: string) => `${clipId}/${lineId}`;

function toggled(current: ReadonlySet<string>, key: string, on: boolean): ReadonlySet<string> {
  const next = new Set(current);
  if (on) next.add(key);
  else next.delete(key);
  return next;
}

export function useVocabulary(
  libraryLabel: string,
  { active, onChanged, onError }: { active: boolean; onChanged: () => Promise<void>; onError: (message: string) => void },
) {
  const [known, setKnown] = useState<ReadonlySet<string>>(new Set());
  const [saved, setSaved] = useState<ReadonlyMap<string, SavedWord>>(new Map());
  const [lines, setLines] = useState<ReadonlySet<string>>(new Set());
  const busy = useRef(new Set<string>());
  const edits = useRef(0);

  useEffect(() => {
    if (!active) return;
    let current = true;
    const before = edits.current;
    wordsApi.list().then(
      (list) => {
        if (!current || edits.current !== before) return;
        setKnown(new Set(list.known.map(lexKeyOf)));
        setSaved(new Map(list.words.map((word) => [lexKeyOf(word), word])));
        setLines(new Set(list.lines.map((line) => lineKey(line.clip_id, line.line_id))));
      },
    ).catch(() => undefined);
    return () => {
      current = false;
    };
  }, [active]);

  async function once(key: string, message: string, action: () => Promise<void>): Promise<boolean> {
    if (busy.current.has(key)) return false;
    busy.current.add(key);
    edits.current += 1;
    try {
      await action();
      return true;
    } catch {
      onError(message);
      return false;
    } finally {
      busy.current.delete(key);
    }
  }

  async function saveWord({ clip, line, word, entry }: WordTarget, memory_trick = "") {
    const card = await wordsApi.save({
      lane: clip.lane,
      word: entry.word,
      reading: entry.reading,
      clip_id: clip.id,
      line_id: line.id,
      word_id: word.id,
      line_text: line.text,
      line_english: line.english,
      clip_audio_ref: { label: libraryLabel, path: line.audio.path },
      english: (word.gloss || entry.senses[0]).slice(0, 300),
      memory_trick,
    });
    setSaved((now) => new Map(now).set(word.lexKey, card));
    setKnown((now) => toggled(now, word.lexKey, false));
    void onChanged().catch(() => undefined);
  }

  return {
    isKnown: (word: WatchWordV3) => known.has(word.lexKey),
    savedCard: (word: WatchWordV3) => saved.get(word.lexKey),
    isLineSaved: (clip: WatchClipV3, line: WatchLineV3) => lines.has(lineKey(clip.id, line.id)),

    toggleKnown: ({ word, entry }: WordTarget) =>
      once(`known:${word.lexKey}`, "Could not update this word. Try again.", async () => {
        const next = !known.has(word.lexKey);
        await wordsApi.setKnown({ lane: entry.lane, word: entry.word, reading: entry.reading, known: next });
        setKnown((now) => toggled(now, word.lexKey, next));
      }),

    toggleWord: (target: WordTarget) =>
      once(`word:${target.word.lexKey}`, "Could not update this word. Try again.", async () => {
        const card = saved.get(target.word.lexKey);
        if (!card) return saveWord(target);
        await sproutApi.deleteCard(card.card_id);
        setSaved((now) => {
          const next = new Map(now);
          next.delete(target.word.lexKey);
          return next;
        });
        void onChanged().catch(() => undefined);
      }),

    saveTrick: (target: WordTarget, memory_trick: string) =>
      once(`word:${target.word.lexKey}`, "Could not save your memory trick. Try again.", async () => {
        const card = saved.get(target.word.lexKey);
        if (!card) return saveWord(target, memory_trick);
        const updated = await wordsApi.update(card.card_id, { memory_trick });
        setSaved((now) => new Map(now).set(target.word.lexKey, updated));
      }),

    toggleLine: (clip: WatchClipV3, line: WatchLineV3) => {
      const key = lineKey(clip.id, line.id);
      return once(`line:${key}`, "Could not update this sentence. Try again.", async () => {
        if (lines.has(key)) await wordsApi.deleteLine(clip.id, line.id);
        else {
          await wordsApi.saveLine({
            clip_id: clip.id,
            line_id: line.id,
            lane: clip.lane,
            text: line.text,
            english: line.english,
            clip_audio_ref: { label: libraryLabel, path: line.audio.path },
          });
        }
        setLines((now) => toggled(now, key, !lines.has(key)));
      });
    },
  };
}

export type Vocabulary = ReturnType<typeof useVocabulary>;
