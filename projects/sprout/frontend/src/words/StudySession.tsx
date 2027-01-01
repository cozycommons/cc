import { useEffect, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { X } from "lucide-react";
import type { CourseRef } from "../../../src/contracts/watch.ts";
import type { ReadingMode, SavedWord } from "../../../src/contracts/words.ts";
import { lexKeyOf } from "../../../src/contracts/watch.ts";
import type { AvatarId } from "../../../src/contracts/table.ts";
import { hasStarterContent, isScored } from "../languages";
import { ProbeRun } from "../level/ProbeRun";
import { useLevels } from "../level/useLevels";
import type { EarCard } from "../api";
import { Avatar } from "../Avatar";
import type { ShellProps } from "../shell";
import { playPhraseAudio, stopSpeaking } from "../speech";
import { wordsApi } from "../clients/words";
import type { ClipAudio } from "./audio";
import { reviewCard } from "./client";
import { FlashCard, type CardFront } from "./FlashCard";
import { MatchPairs } from "./MatchPairs";
import { nextTurns, type StudyItem, type Turn } from "./session";
import { syllablesOf } from "./syllables";

interface StudySessionProps extends Pick<ShellProps, "onShadow" | "onOpenClip" | "onOpenCourseLesson"> {
  items: StudyItem[];
  matches: StudyItem[];
  front: CardFront;
  companion: AvatarId;
  readingMode: ReadingMode;
  bridgeVisible: boolean;
  courseRefs: ReadonlyMap<string, CourseRef[]>;
  audio: ClipAudio;
  onSavedWord: (word: SavedWord) => void;
  onGraded: (card: EarCard) => void;
  onClose: () => void;
}

export function StudySession({
  items,
  matches,
  front,
  companion,
  readingMode,
  bridgeVisible,
  courseRefs,
  audio,
  onShadow,
  onOpenClip,
  onOpenCourseLesson,
  onSavedWord,
  onGraded,
  onClose,
}: StudySessionProps) {
  const [queue, setQueue] = useState<Turn[]>(() => items.map((item) => ({ item, again: false })));
  const [step, setStep] = useState(0);
  const [matching, setMatching] = useState(false);
  const { levels } = useLevels();
  const [probing, setProbing] = useState(false);
  const [spoke, setSpoke] = useState(false);
  const [tricks, setTricks] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => () => stopSpeaking(), []);
  useEffect(() => {
    const refs = items.flatMap((item) => (item.saved?.clip_audio_ref ? [item.saved.clip_audio_ref] : []));
    void audio.prepare(refs).catch(() => undefined);
  }, [items, audio.prepare]);

  const turn = queue[0];

  function play(item: StudyItem) {
    setProblem(null);
    const ref = item.saved?.clip_audio_ref;
    if (!ref) {
      void playPhraseAudio(undefined, item.text, item.lane);
      return;
    }
    stopSpeaking();
    void audio.play(ref).catch(() => setProblem("Clip audio is not available right now."));
  }

  function say(item: StudyItem) {
    const { lane } = item;
    const syllables = syllablesOf(lane, item.text, item.reading);
    if (!syllables || !isScored(lane)) return null;
    return (recall: boolean) =>
      onShadow({
        lane,
        text: item.text,
        english: item.card.english,
        syllables: syllables.map((syllable) => ({ ...syllable, asrOk: true })),
        audio: null,
        f0: null,
        courseRefs: courseRefs.get(item.saved?.clip_id ?? ""),
        recall,
        nodeIds: item.reading ? [`word:${lexKeyOf({ lane: item.lane, word: item.text, reading: item.reading })}`] : [],
        onResult: (_, passed) => {
          if (passed) setSpoke(true);
        },
      });
  }

  async function grade(rating: 1 | 3, hint: boolean) {
    if (!turn || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const { card } = await reviewCard(turn.item.card.id, rating, { hint, mode: spoke ? "speak" : "flip" });
      onGraded(card);
      const rest = nextTurns(queue, rating !== 1);
      setQueue(rest);
      setStep((current) => current + 1);
      setSpoke(false);
      if (rest.length === 0) {
        setProbing(levels !== null);
        setMatching(matches.length >= 2);
      }
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Could not save that answer");
    } finally {
      setBusy(false);
    }
  }

  const lane = items[0]?.lane;
  const probed = lane !== undefined && hasStarterContent(lane) ? lane : null;
  const extra = !turn && probing && probed !== null;
  const done = !turn && !matching && !extra;

  return (
    <section className="wd-session" aria-label="Study session">
      <div className="wd-session-head">
        <Button className="sf-icon-btn" aria-label="End study session" onClick={onClose}>
          <X size={20} aria-hidden="true" />
        </Button>
        <progress max={step + queue.length || 1} value={step} aria-label="Session progress" />
      </div>
      {problem && <p className="wd-problem" role="alert">{problem}</p>}

      {turn && (
        <FlashCard
          key={`${turn.item.card.id}-${turn.again}`}
          turn={
            turn.item.saved && tricks[turn.item.card.id] !== undefined
              ? { ...turn, item: { ...turn.item, saved: { ...turn.item.saved, memory_trick: tricks[turn.item.card.id] } } }
              : turn
          }
          front={front}
          readingMode={readingMode}
          bridgeVisible={bridgeVisible}
          courseRefs={courseRefs.get(turn.item.saved?.clip_id ?? "") ?? []}
          busy={busy}
          onPlay={() => play(turn.item)}
          onGrade={(rating, hint) => void grade(rating, hint)}
          onSay={say(turn.item)}
          onSaveTrick={async (memory_trick) => {
            try {
              const updated = await wordsApi.update(turn.item.card.id, { memory_trick });
              setTricks((current) => ({ ...current, [turn.item.card.id]: memory_trick }));
              onSavedWord(updated);
            } catch (error) {
              setProblem("Could not save your memory trick.");
              throw error;
            }
          }}
          onOpenClip={
            turn.item.saved?.clip_id
              ? () => onOpenClip({ clipId: turn.item.saved!.clip_id, lineId: turn.item.saved!.line_id || undefined })
              : null
          }
          onOpenCourse={onOpenCourseLesson}
        />
      )}

      {extra && <ProbeRun lane={probed} readingMode={readingMode} onDone={() => setProbing(false)} />}
      {matching && !extra && <MatchPairs items={matches} readingMode={readingMode} onDone={() => setMatching(false)} />}

      {done && (
        <div className="wd-done">
          <Avatar id={companion} mood="cheer" size={128} />
          <h2>Nice work</h2>
          <p>{items.length === 1 ? "1 word" : `${items.length} words`} studied.</p>
          <Button className="sf-btn" onClick={onClose}>
            Done
          </Button>
        </div>
      )}
    </section>
  );
}
