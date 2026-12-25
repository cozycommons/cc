import { lazy, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button } from "@ui-sdk/react/button";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Blocks, Headphones } from "lucide-react";
import type { KnownWord, SavedLine, SavedWord } from "../../../src/contracts/words.ts";
import type { EarCard, FridgeLibraryItem, sproutApi } from "../api";
import { Avatar, companionOf } from "../Avatar";
import { wordsApi } from "../clients/words";
import { CommutePlayer } from "../commute/CommutePlayer";
import { buildCommuteQueue } from "../commute/queue";
import { usePublished } from "../graph/feed";
import { LazyBoundary } from "../LazyBoundary";
import type { ShellProps } from "../shell";
import { playPhraseAudio } from "../speech";
import { useClipAudio } from "./audio";
import type { CardFront } from "./FlashCard";
import { dueSession, matchSet, studyItem, type StudyItem } from "./session";
import { StudySession } from "./StudySession";
import { WordLists } from "./WordLists";
import "./words.css";

const SentenceBuilder = lazy(() =>
  import("../play/SentenceBuilder").then((mod) => ({ default: mod.SentenceBuilder })),
);

export interface WordsViewProps extends ShellProps {
  bridgeVisible: boolean;
  cards: EarCard[];
  feedLibrary: FridgeLibraryItem | null;
  onDeleteCard: (cardId: string) => Promise<void>;
  onCreateCard: (card: Parameters<typeof sproutApi.createCard>[0]) => Promise<void>;
  onOpenPractice: () => void;
  onOpenOnboarding: () => void;
}

interface Words {
  words: SavedWord[];
  known: KnownWord[];
  lines: SavedLine[];
}

const frontKey = (userId: string | null) => `sprout:${userId}:card-front`;

function loadFront(userId: string | null): CardFront {
  const saved = window.localStorage.getItem(frontKey(userId));
  return saved === "meaning" || saved === "sound" ? saved : "word";
}

export function WordsView({
  lane,
  userId,
  prefs,
  bridgeVisible,
  cards,
  feedLibrary,
  onDeleteCard,
  onCreateCard,
  onOpenPractice,
  onOpenOnboarding,
  onPrefsChange,
  onOpenClip,
  onOpenCourseLesson,
  onShadow,
  onStateChanged,
}: WordsViewProps) {
  const [data, setData] = useState<Words>({ words: [], known: [], lines: [] });
  const { published } = usePublished(feedLibrary?.library_id ?? null);
  const courseRefs = useMemo(
    () => new Map((published.feed?.clips ?? []).map((clip) => [clip.clipId, clip.courseRefs ?? []])),
    [published],
  );
  const [front, setFront] = useState<CardFront>(() => loadFront(userId));
  const [session, setSession] = useState<{ items: StudyItem[]; matches: StudyItem[] } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [commuting, setCommuting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const audio = useClipAudio(feedLibrary);
  const studied = useRef(false);
  const refresh = useRef(onStateChanged);
  refresh.current = onStateChanged;

  const load = useCallback(async () => {
    try {
      const next = await wordsApi.list();
      setData({ words: next.words ?? [], known: next.known ?? [], lines: next.lines ?? [] });
    } catch {
      setProblem("Could not load your saved words.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, cards.length]);

  useEffect(() => {
    const refs = [...data.words, ...data.lines].flatMap((entry) => (entry.clip_audio_ref ? [entry.clip_audio_ref] : []));
    if (refs.length > 0) void audio.prepare(refs).catch(() => undefined);
  }, [data.words, data.lines, audio.prepare]);

  useEffect(
    () => () => {
      if (studied.current) void refresh.current();
    },
    [],
  );

  const items = useMemo(() => {
    const saved = new Map(data.words.map((word) => [word.card_id, word]));
    return cards.map((card) => studyItem(card, saved.get(card.id) ?? null, lane));
  }, [cards, data.words, lane]);

  const commuteTracks = useMemo(() => buildCommuteQueue(items, data.lines), [items, data.lines]);

  const due = dueSession(items, Date.now());
  const fresh = due.filter((item) => item.card.reps === 0).length;
  const headline =
    due.length === 0
      ? "You're all caught up"
      : fresh === due.length
        ? `${due.length} new ${due.length === 1 ? "word" : "words"} to study`
        : `${due.length} ${due.length === 1 ? "word" : "words"} to review`;

  function run(action: Promise<unknown>, failure: string) {
    setProblem(null);
    action.then(load, () => setProblem(failure));
  }

  function play(item: StudyItem) {
    setProblem(null);
    const ref = item.saved?.clip_audio_ref;
    if (ref) void audio.play(ref).catch(() => setProblem("Clip audio is not available right now."));
    else void playPhraseAudio(undefined, item.text, item.lane);
  }

  function closeSession() {
    setSession(null);
    studied.current = false;
    void refresh.current();
    void load();
  }

  if (playing) {
    return (
      <LazyBoundary>
        <SentenceBuilder
          lane={lane}
          prefs={prefs}
          savedLines={data.lines}
          bites={published.bites}
          graph={published.graph}
          audio={audio}
          onPrefsChange={onPrefsChange}
          onShadow={onShadow}
          onStateChanged={onStateChanged}
          onClose={() => {
            setPlaying(false);
            void refresh.current();
            void load();
          }}
        />
      </LazyBoundary>
    );
  }

  if (commuting) {
    return (
      <CommutePlayer
        tracks={commuteTracks}
        readingMode={prefs.reading_mode}
        feedLibrary={feedLibrary}
        onClose={() => setCommuting(false)}
      />
    );
  }

  if (session) {
    return (
      <StudySession
        items={session.items}
        matches={session.matches}
        front={front}
        companion={companionOf(prefs)}
        readingMode={prefs.reading_mode}
        bridgeVisible={bridgeVisible}
        courseRefs={courseRefs}
        audio={audio}
        onShadow={onShadow}
        onOpenClip={onOpenClip}
        onOpenCourseLesson={onOpenCourseLesson}
        onSavedWord={(word) =>
          setData((current) => ({
            ...current,
            words: current.words.map((entry) => (entry.card_id === word.card_id ? word : entry)),
          }))
        }
        onClose={closeSession}
      />
    );
  }

  return (
    <div className="wd">
      {problem && <p className="wd-problem" role="alert">{problem}</p>}

      <section className="wd-hero" aria-labelledby="words-hero">
        <div>
          <h1 id="words-hero">{headline}</h1>
          <p>{due.length > 0 ? "About 2 minutes" : "Save words while you watch, then come back."}</p>
          <div className="wd-hero-actions">
            {due.length > 0 && (
              <Button
                className="wd-study"
                onClick={() => {
                  studied.current = true;
                  setSession({ items: due, matches: matchSet(due, items) });
                }}
              >
                Study
              </Button>
            )}
            <Button className="wd-play-btn" onClick={() => setPlaying(true)}>
              <Blocks size={18} aria-hidden="true" />
              Build sentences
            </Button>
            {commuteTracks.length > 0 && (
              <Button className="wd-commute" onClick={() => setCommuting(true)}>
                <Headphones size={17} aria-hidden="true" /> Commute audio
              </Button>
            )}
          </div>
        </div>
        <Avatar id={companionOf(prefs)} mood={due.length === 0 ? "cheer" : "idle"} size={96} />
      </section>

      <div className="wd-setting">
        <span id="card-front-label">Card front</span>
        <SegmentedControl
          className="sf-seg"
          aria-labelledby="card-front-label"
          value={front}
          onValueChange={(value) => {
            if (value !== "word" && value !== "meaning" && value !== "sound") return;
            setFront(value);
            window.localStorage.setItem(frontKey(userId), value);
          }}
        >
          <SegmentedControlItem value="word">Word</SegmentedControlItem>
          <SegmentedControlItem value="meaning">Meaning</SegmentedControlItem>
          <SegmentedControlItem value="sound">Sound</SegmentedControlItem>
        </SegmentedControl>
      </div>

      <WordLists
        items={items}
        known={data.known}
        lines={data.lines}
        readingMode={prefs.reading_mode}
        opts={prefs.display_opts}
        graph={published.graph}
        courseRefs={courseRefs}
        onOpenClip={onOpenClip}
        onOpenCourseLesson={onOpenCourseLesson}
        onPlayItem={play}
        onPlayLine={(line) => {
          if (line.clip_audio_ref) {
            void audio.play(line.clip_audio_ref).catch(() => setProblem("Clip audio is not available right now."));
          }
        }}
        onKnow={({ lane: wordLane, word, reading }, known) =>
          run(wordsApi.setKnown({ lane: wordLane, word, reading, known }), "Could not update that word.")
        }
        onDeleteCard={(cardId) => run(onDeleteCard(cardId), "Could not remove that word.")}
        onDeleteLine={(line) => run(wordsApi.deleteLine(line.clip_id, line.line_id), "Could not remove that sentence.")}
      />

      <AddPhrase
        lane={lane}
        onCreate={async (card) => {
          setProblem(null);
          try {
            await onCreateCard(card);
            return true;
          } catch {
            setProblem("Could not add that phrase.");
            return false;
          }
        }}
      />

      <div className="wd-row">
        <Button className="wd-link" onClick={onOpenPractice}>
          Browse phrase packs
        </Button>
        <Button className="wd-link" onClick={onOpenOnboarding}>
          Check my level
        </Button>
      </div>
    </div>
  );
}

function AddPhrase({
  lane,
  onCreate,
}: {
  lane: ShellProps["lane"];
  onCreate: (card: Parameters<typeof sproutApi.createCard>[0]) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const system = lane === "cantonese" ? "Jyutping" : "Pinyin";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const field = (name: string) => String(form.get(name) ?? "").trim();
    const [text, reading, english] = [field("text"), field("reading"), field("english")];
    if (!text || !english) return;
    setBusy(true);
    const added = await onCreate(
      lane === "cantonese"
        ? { canto_trad: text, canto_jyutping: reading, english }
        : { mando_trad: text, mando_pinyin: reading, english },
    );
    setBusy(false);
    if (added) setOpen(false);
  }

  return (
    <section className="wd-add">
      <Button className="wd-chip" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {open ? "Close" : "Add your own phrase"}
      </Button>
      {open && (
        <form onSubmit={(event) => void submit(event)}>
          <label>
            {lane === "cantonese" ? "Cantonese phrase" : "Taiwan Mandarin phrase"}
            <input name="text" required maxLength={240} />
          </label>
          <label>
            {system} (optional)
            <input name="reading" maxLength={400} />
          </label>
          <label>
            Meaning
            <input name="english" required maxLength={300} />
          </label>
          <Button type="submit" className="sf-btn" disabled={busy}>
            Save
          </Button>
        </form>
      )}
    </section>
  );
}
