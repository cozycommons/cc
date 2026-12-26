import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { ArrowRight, Check, RotateCcw, Sparkles, Star, Volume2, X } from "lucide-react";
import type { FeedManifest, LaneType, MediaRef } from "../../../src/contracts/watch.ts";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import { fridgeApi, type FridgeLibraryItem } from "../api";
import { companionOf } from "../Avatar";
import { graphApi } from "../clients/graph";
import { Critter, type CritterMood } from "../critters/Critter";
import { getFridgeTicket, peekFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
import { PictureSvg } from "../kids/pictures";
import { newestPerLabel } from "../libraries";
import { RubyText, RubyWord } from "../tone/RubyText";
import type { ClipAudio } from "../words/audio";
import type { StudyItem } from "../words/session";
import { buildQuizRounds, quizGraphNodes, type QuizRound } from "./model";
import "./kidsQuiz.css";

export interface KidsQuizProps {
  lane: LaneType;
  prefs: UserPrefs;
  items: readonly StudyItem[];
  feed: FeedManifest | null;
  feedLibrary: FridgeLibraryItem | null;
  audio: ClipAudio;
  onClose: () => void;
  onCredited?: () => void;
}

const CARD_TONES = ["sun", "mint", "sky"] as const;
const CONFETTI_COUNT = 12;

function usePosterUrl(ref: MediaRef | null, feedLibrary: FridgeLibraryItem | null): string | null {
  const [url, setUrl] = useState<string | null>(() => {
    if (!ref || !feedLibrary || feedLibrary.label !== ref.label) return null;
    const ticket = peekFridgeTicket(feedLibrary.library_id);
    return ticket ? (safeFridgeMemberUrl(ticket.base_url, ref.path) ?? null) : null;
  });

  useEffect(() => {
    if (!ref) {
      setUrl(null);
      return;
    }
    let active = true;
    (async () => {
      try {
        let libraryId = feedLibrary && feedLibrary.label === ref.label ? feedLibrary.library_id : null;
        if (!libraryId) {
          const match = newestPerLabel(await fridgeApi.library()).find((entry) => entry.label === ref.label);
          libraryId = match?.library_id ?? null;
        }
        if (!libraryId || !active) return;
        const ticket = peekFridgeTicket(libraryId) ?? (await getFridgeTicket(libraryId));
        if (!active) return;
        setUrl(safeFridgeMemberUrl(ticket.base_url, ref.path) ?? null);
      } catch {
        if (active) setUrl(null);
      }
    })();
    return () => {
      active = false;
    };
  }, [ref?.label, ref?.path, feedLibrary?.library_id, feedLibrary?.label]);

  return url;
}

export function KidsQuiz({
  lane,
  prefs,
  items,
  feed,
  feedLibrary,
  audio,
  onClose,
  onCredited,
}: KidsQuizProps) {
  const { prepare, play, stop } = audio;
  const kidsOnly = prefs.audience_preset === "kids";
  const companion = companionOf(prefs);
  const [choiceCount, setChoiceCount] = useState<2 | 3>(() => (kidsOnly ? 2 : 3));
  const [run, setRun] = useState(0);
  const [index, setIndex] = useState(0);
  const [solved, setSolved] = useState(false);
  const [done, setDone] = useState(false);
  const [tried, setTried] = useState<string[]>([]);
  const [wiggleId, setWiggleId] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [stars, setStars] = useState(0);
  const [posterBroken, setPosterBroken] = useState(false);
  const [audioNote, setAudioNote] = useState<string | null>(null);
  const creditedRef = useRef(new Set<string>());
  const wiggleTimer = useRef(0);
  const listenTimer = useRef(0);

  const rounds = useMemo<QuizRound[]>(
    () =>
      buildQuizRounds({
        lane,
        items,
        feed,
        feedLabel: feedLibrary?.label ?? null,
        kidsOnly,
        choiceCount,
        companion,
        seed: `run-${run}`,
      }),
    [lane, items, feed, feedLibrary?.label, kidsOnly, choiceCount, companion, run],
  );

  const round = rounds[index] ?? null;
  const posterRef = round?.media.kind === "poster" ? round.media.ref : null;
  const audioLabel = round?.audioRef?.label;
  const audioPath = round?.audioRef?.path;
  const posterUrl = usePosterUrl(posterRef, feedLibrary);

  useEffect(() => {
    const refs = rounds.flatMap((entry) => (entry.audioRef ? [entry.audioRef] : []));
    if (refs.length > 0) void prepare(refs).catch(() => undefined);
  }, [rounds, prepare]);

  useEffect(
    () => () => {
      window.clearTimeout(wiggleTimer.current);
      window.clearTimeout(listenTimer.current);
    },
    [],
  );

  const playRoundAudio = useCallback(
    (ref: MediaRef | null, userInitiated: boolean) => {
      if (!ref) return;
      setAudioNote(null);
      setListening(true);
      window.clearTimeout(listenTimer.current);
      void play(ref).then(
        () => {
          listenTimer.current = window.setTimeout(() => setListening(false), 1400);
        },
        () => {
          setListening(false);
          if (userInitiated) setAudioNote("Clip audio is not ready right now.");
        },
      );
    },
    [play],
  );

  useEffect(() => {
    setPosterBroken(false);
    setAudioNote(null);
    if (done || !audioLabel || !audioPath) return;
    playRoundAudio({ label: audioLabel, path: audioPath }, false);
    return stop;
  }, [run, round?.id, audioLabel, audioPath, done, playRoundAudio, stop]);

  function reset(nextChoiceCount?: 2 | 3) {
    if (nextChoiceCount) setChoiceCount(nextChoiceCount);
    setRun((count) => count + 1);
    setIndex(0);
    setSolved(false);
    setDone(false);
    setTried([]);
    setWiggleId(null);
    setStars(0);
    setPosterBroken(false);
    setAudioNote(null);
    creditedRef.current.clear();
  }

  function creditRound(activeRound: QuizRound) {
    const key = `${run}:${activeRound.id}`;
    if (creditedRef.current.has(key)) return;
    creditedRef.current.add(key);
    const nodeIds = quizGraphNodes(activeRound);
    if (nodeIds.length === 0) return;
    void Promise.allSettled(nodeIds.map((nodeId) => graphApi.event(nodeId, "recognized"))).then(() => {
      onCredited?.();
    });
  }

  function pick(choiceId: string) {
    if (!round || solved) return;
    window.clearTimeout(listenTimer.current);
    setListening(false);
    if (choiceId === round.target.id) {
      setSolved(true);
      setWiggleId(null);
      if (tried.length === 0) setStars((count) => count + 1);
      creditRound(round);
      return;
    }
    setTried((current) => (current.includes(choiceId) ? current : [...current, choiceId]));
    setWiggleId(choiceId);
    window.clearTimeout(wiggleTimer.current);
    wiggleTimer.current = window.setTimeout(() => setWiggleId(null), 460);
  }

  function advance() {
    if (index + 1 >= rounds.length) {
      setDone(true);
      return;
    }
    setIndex((current) => current + 1);
    setSolved(false);
    setTried([]);
    setWiggleId(null);
  }

  if (done || !round) {
    return (
      <section className="kq" aria-labelledby="kq-done-title" data-lane={lane}>
        <div className="kq-head">
          <Button className="sf-icon-btn" aria-label="Close picture quiz" onClick={onClose}>
            <X size={20} aria-hidden="true" />
          </Button>
          <span className="kq-count">All done!</span>
        </div>

        <div className="kq-done">
          <div className="kq-celebrate">
            <span className="kq-buddy kq-buddy--big">
              <Critter id={companion} mood="cheer" />
            </span>
            <ConfettiBurst active />
          </div>
          <h2 id="kq-done-title">You did it!</h2>
          <p className="kq-done-stars" aria-label={`${stars} first-try stars out of ${rounds.length}`}>
            <Star size={20} fill="currentColor" aria-hidden="true" />
            <span>
              {rounds.length} {rounds.length === 1 ? "picture" : "pictures"} matched
              {stars > 0 ? ` · ${stars} first-try ${stars === 1 ? "star" : "stars"}` : ""}
            </span>
          </p>
          <div className="kq-done-actions">
            <Button className="sf-btn" onClick={() => reset()}>
              <RotateCcw size={18} aria-hidden="true" />
              <span>Play again</span>
            </Button>
            <Button className="kq-ghost" onClick={onClose}>
              Back to words
            </Button>
          </div>
        </div>
      </section>
    );
  }

  const mood: CritterMood = solved ? "cheer" : listening ? "listen" : tried.length > 0 ? "check" : "idle";
  const showPoster = round.media.kind === "poster" && posterUrl && !posterBroken;

  return (
    <section className="kq" aria-labelledby="kq-title" data-lane={lane}>
      <h2 id="kq-title" className="kq-sr-only">Picture quiz</h2>
      <div className="kq-head">
        <Button className="sf-icon-btn" aria-label="Close picture quiz" onClick={onClose}>
          <X size={20} aria-hidden="true" />
        </Button>
        <progress max={rounds.length} value={index + (solved ? 1 : 0)} aria-label="Quiz progress" />
        <span className="kq-count">{index + 1} / {rounds.length}</span>
      </div>

      <div className="kq-controls">
        <SegmentedControl
          className="sf-seg"
          aria-label="Choices per round"
          value={String(choiceCount)}
          onValueChange={(value) => {
            if (value === "2" || value === "3") {
              const next = value === "2" ? 2 : 3;
              if (next !== choiceCount) reset(next);
            }
          }}
        >
          <SegmentedControlItem value="2">2 cards</SegmentedControlItem>
          <SegmentedControlItem value="3">3 cards</SegmentedControlItem>
        </SegmentedControl>
      </div>

      <div className="kq-stage">
        <div className="kq-hero">
          <span className="kq-buddy">
            <Critter id={companion} mood={mood} />
          </span>

          <div className="kq-picture-wrap">
            <div className="kq-picture-frame" data-kind={showPoster ? "poster" : round.media.kind}>
              {showPoster ? (
                <img
                  className="kq-poster"
                  src={posterUrl}
                  alt={round.media.alt}
                  onError={() => setPosterBroken(true)}
                />
              ) : round.media.kind === "picture" ? (
                <PictureSvg id={round.media.pictureId} label={round.media.alt} />
              ) : (
                <span className="kq-scene-critter" role="img" aria-label={round.media.alt}>
                  <Critter id={round.media.kind === "critter" ? round.media.critterId : companion} mood={mood} />
                </span>
              )}
              <ConfettiBurst active={solved} />
            </div>

            {round.audioRef ? (
              <Button
                className="kq-listen"
                aria-label="Listen to clip"
                onClick={() => playRoundAudio(round.audioRef, true)}
              >
                <Volume2 size={20} aria-hidden="true" />
                <span>Listen</span>
              </Button>
            ) : (
              <p className="kq-read-cue">Read it aloud together</p>
            )}
            {audioNote && <p className="kq-audio-note" role="status">{audioNote}</p>}
          </div>
        </div>

        <div
          className="kq-choices"
          data-count={choiceCount}
          role="group"
          aria-label="Word choices"
        >
          {round.choices.map((choice, slot) => {
            const isRight = solved && choice.id === round.target.id;
            const isWiggle = wiggleId === choice.id;
            const isTried = tried.includes(choice.id);
            const state = isRight ? "right" : isWiggle ? "wiggle" : isTried ? "tried" : undefined;
            return (
              <Button
                key={choice.id}
                className="kq-choice"
                data-tone={CARD_TONES[slot % CARD_TONES.length]}
                data-state={state}
                aria-pressed={isRight}
                onClick={() => pick(choice.id)}
              >
                <RubyText opts={prefs.display_opts} readingMode={prefs.reading_mode}>
                  <RubyWord lane={lane} word={choice} />
                </RubyText>
                {isRight && (
                  <span className="kq-badge-right" aria-hidden="true">
                    <Check size={18} strokeWidth={3} />
                  </span>
                )}
              </Button>
            );
          })}
        </div>

        <div className="kq-foot">
          <p className="kq-status" data-solved={solved} role="status" aria-live="polite">
            {solved ? (
              <>
                <Sparkles size={18} aria-hidden="true" />
                <span>Nice! · {round.target.english}</span>
              </>
            ) : tried.length > 0 ? (
              <span>Try again!</span>
            ) : (
              <span>Tap the matching card</span>
            )}
          </p>

          {solved && (
            <Button className="sf-btn kq-next" onClick={advance}>
              <span>{index + 1 >= rounds.length ? "Finish" : "Next"}</span>
              <ArrowRight size={18} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}

function ConfettiBurst({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <div className="kq-confetti" aria-hidden="true" data-testid="kids-quiz-confetti">
      {Array.from({ length: CONFETTI_COUNT }, (_, idx) => (
        <span key={idx} className="kq-piece" data-piece={idx} />
      ))}
    </div>
  );
}
