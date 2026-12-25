import { useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { BookOpen, CloudCheck, Play, VolumeX } from "lucide-react";
import type { CourseRef, FeedCard, WatchClipV3, WatchLineV3, WatchWordV3 } from "../../../src/contracts/watch.ts";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import { cueAt, startCue, type Cue } from "./cues";
import { Deck } from "./Deck";
import { Rail, type Speed } from "./Rail";
import type { Vocabulary } from "./useVocabulary";

interface ClipSlideProps {
  card: FeedCard;
  clip: WatchClipV3 | null;
  posterUrl: string | undefined;
  portrait: boolean;
  current: boolean;
  playing: boolean;
  paused: boolean;
  sound: boolean;
  failed: boolean;
  offlineReady?: boolean;
  speed: Speed;
  prefs: UserPrefs;
  pickedId: string | null;
  vocabulary: Vocabulary;
  getVideo: () => HTMLVideoElement | null;
  onStage: () => void;
  onSound: () => void;
  onRetry: () => void;
  onReplay?: () => void;
  onWord: (clip: WatchClipV3, active: WatchLineV3, tapped: WatchLineV3, word: WatchWordV3) => void;
  onDismiss: () => void;
  onReadings: () => void;
  onSpeed: (speed: Speed) => void;
  onShadow: (clip: WatchClipV3, line: WatchLineV3) => void;
  onOpenCourse: (ref: CourseRef) => void;
}

const LOOP_SLACK_MS = 60;
const MAX_SHADOW_SYLLABLES = 40;

export function canShadow(line: WatchLineV3): boolean {
  const count = line.words.reduce((total, word) => total + word.syllables.length, 0);
  return line.shadow.ok && count > 0 && count <= MAX_SHADOW_SYLLABLES;
}

export function ClipSlide({
  card,
  clip,
  posterUrl,
  portrait,
  current,
  playing,
  paused,
  sound,
  failed,
  offlineReady = false,
  speed,
  prefs,
  pickedId,
  vocabulary,
  getVideo,
  onStage,
  onSound,
  onRetry,
  onReplay,
  onWord,
  onDismiss,
  onReadings,
  onSpeed,
  onShadow,
  onOpenCourse,
}: ClipSlideProps) {
  const [liveCue, setLiveCue] = useState<Cue>(startCue);
  const [loopId, setLoopId] = useState<string | null>(null);
  const prevMsRef = useRef<number | null>(null);
  const cue = current ? liveCue : startCue;
  const line = clip?.lines[cue.line];
  const loopLine = clip?.lines.find((candidate) => candidate.id === loopId);
  const courseRef = card.courseRefs?.[0] ?? clip?.courseRefs?.[0];

  useEffect(() => {
    if (!current) return;
    prevMsRef.current = null;
    return () => {
      setLiveCue(startCue);
      setLoopId(null);
      prevMsRef.current = null;
    };
  }, [current]);

  useEffect(() => {
    if (!clip || !playing) return;
    let frame = requestAnimationFrame(function tick() {
      const video = getVideo();
      if (video) {
        let ms = Math.round(video.currentTime * 1000);
        const prevMs = prevMsRef.current;
        if (loopLine && (ms >= loopLine.endMs || ms < loopLine.startMs - LOOP_SLACK_MS)) {
          if (prevMs !== null && ms >= loopLine.endMs && prevMs < loopLine.endMs) {
            onReplay?.();
          }
          ms = loopLine.startMs;
          video.currentTime = ms / 1000;
        } else if (
          !loopLine &&
          prevMs !== null &&
          prevMs - ms > 1500 &&
          prevMs >= clip.durationMs * 0.7 &&
          ms <= 1000
        ) {
          onReplay?.();
        }
        prevMsRef.current = ms;
        const next = cueAt(clip.lines, ms);
        setLiveCue((now) => (now.line === next.line && now.word === next.word ? now : next));
      }
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [clip, playing, loopLine, getVideo, onReplay]);

  return (
    <article
      className="wt-slide"
      aria-label={card.title}
      data-clip={card.clipId}
      data-current={current}
      data-orientation={portrait ? "portrait" : "landscape"}
      inert={!current}
    >
      <div className="wt-peek">{posterUrl && <img src={posterUrl} alt="" />}</div>
      <div className="wt-screen">
        {posterUrl && <img className="wt-poster" src={posterUrl} alt="" />}
        <Button
          className="wt-stage"
          aria-label={paused ? "Play clip" : "Pause clip"}
          onClick={onStage}
        >
          {paused && !pickedId && <Play size={44} fill="currentColor" aria-hidden="true" />}
        </Button>
        {!sound && !failed && (
          <Button className="wt-sound" onClick={onSound}>
            <VolumeX size={18} aria-hidden="true" />
            Tap for sound
          </Button>
        )}
      </div>
      <div className="wt-meta">
        {card.show.title !== card.title && <span className="wt-source">{card.show.title}</span>}
        <h2>{card.title}</h2>
        {offlineReady && (
          <span className="wt-offline-badge" data-testid="offline-ready-badge">
            <CloudCheck size={13} aria-hidden="true" />
            Offline ready
          </span>
        )}
        {courseRef && (
          <Button className="wt-course" title={courseRef.title} onClick={() => onOpenCourse(courseRef)}>
            <BookOpen size={15} aria-hidden="true" />
            Learn more in course
          </Button>
        )}
      </div>
      {failed ? (
        <div className="wt-failed" role="alert">
          <p>This clip did not load.</p>
          <Button className="sf-btn" onClick={onRetry}>Try again</Button>
        </div>
      ) : clip && line ? (
        <div
          className="wt-body"
          onClick={(event) => {
            if (event.target instanceof Element && !event.target.closest("button, [role=menu]")) onDismiss();
          }}
        >
          <Deck
            clip={clip}
            cue={cue}
            opts={prefs.display_opts}
            readingMode={prefs.reading_mode}
            pickedId={pickedId}
            onWord={(tapped, word) => onWord(clip, line, tapped, word)}
          />
          <Rail
            looping={loopLine !== undefined}
            readings={prefs.reading_mode !== "hanzi"}
            speed={speed}
            lineSaved={vocabulary.isLineSaved(clip, line)}
            canShadow={canShadow(line)}
            onLoop={() => setLoopId(loopLine ? null : line.id)}
            onReadings={onReadings}
            onSpeed={onSpeed}
            onSaveLine={() => void vocabulary.toggleLine(clip, line)}
            onShadow={() => onShadow(clip, line)}
          />
        </div>
      ) : (
        <p className="wt-wait" role="status">Loading clip</p>
      )}
    </article>
  );
}
