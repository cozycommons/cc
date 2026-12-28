import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { BookOpen, ChevronLeft, Mic, Volume2, VolumeX, X } from "lucide-react";
import type { AvatarId, BiteFeedback } from "../../../src/contracts/table.ts";
import type { BiteAudio, BiteItem } from "../../../src/contracts/watch.ts";
import { hasStarterContent, isScored, scriptTag } from "../languages";
import { ProbeRun } from "../level/ProbeRun";
import { useLevels } from "../level/useLevels";
import type { FridgeLibraryItem } from "../api";
import type { ShellProps } from "../shell";
import { patternIdsIn, spokenNodeIds } from "../graph/core";
import { Avatar } from "../Avatar";
import { coursesOf, uniqueCourses, type Graph } from "../graph/model";
import { useClipAudio } from "../words/audio";
import { readingOf, scoreOf, stepsFor, type Phrase } from "./bites";
import { shareText } from "./share";
import { loadClipBite, type ClipBite } from "./clip";
import type { Pool } from "./openBites";

/** "Too easy" moves the learner's level and says nothing about the bite. */
export type BiteAnswer = BiteFeedback | "too_easy";

interface BitePlayerProps extends Pick<ShellProps, "prefs" | "onShadow" | "onOpenCourseLesson"> {
  bite: BiteItem;
  pool: Pool;
  feedLibrary: FridgeLibraryItem | null;
  receiptText: string;
  graph: Graph;
  companion: AvatarId;
  onProgress: () => void;
  onFinish: (score: number | null) => void;
  onFeedback: (feedback: BiteAnswer) => Promise<unknown>;
  onUnavailable: () => void;
  onClose: () => void;
}

export function BitePlayer({
  bite,
  pool,
  feedLibrary,
  receiptText,
  graph,
  companion,
  prefs,
  onShadow,
  onOpenCourseLesson,
  onProgress,
  onFinish,
  onFeedback,
  onUnavailable,
  onClose,
}: BitePlayerProps) {
  const [clip, setClip] = useState<ClipBite | null>(null);
  const [failed, setFailed] = useState(false);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [revealed, setRevealed] = useState<Record<number, boolean>>({});
  const [finished, setFinished] = useState(false);
  const [probing, setProbing] = useState(false);
  const { levels, plan } = useLevels();
  const [problem, setProblem] = useState<string | null>(null);
  const audio = useClipAudio(feedLibrary);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => heading.current?.focus({ preventScroll: true }), []);

  useEffect(() => {
    if (bite.kind !== "clip" || !feedLibrary) return;
    let active = true;
    loadClipBite(feedLibrary, bite).then(
      (loaded) => active && setClip(loaded),
      () => active && setFailed(true),
    );
    return () => {
      active = false;
    };
  }, [bite, feedLibrary?.library_id]);

  const steps = useMemo(() => stepsFor(bite, clip?.lines ?? [], pool), [bite, clip, pool]);
  const step = steps[index];
  const loading = bite.kind === "clip" && !clip;

  useEffect(() => {
    const refs = steps.flatMap((entry) => (entry.type === "watch" || !entry.phrase.audio ? [] : [entry.phrase.audio.ref]));
    if (refs.length > 0) void audio.prepare(refs).catch(() => undefined);
  }, [steps, audio.prepare]);

  const speaker = (sound: BiteAudio | null, label: string) =>
    sound && (
      <Button
        className="sf-icon-btn"
        aria-label={`Play ${label}`}
        onClick={() => void audio.play(sound.ref).catch(() => setProblem("Audio is not available right now."))}
      >
        <Volume2 size={20} aria-hidden="true" />
      </Button>
    );

  const sound = (audioOf: BiteAudio | null, label: string) =>
    speaker(audioOf, label) ?? (
      <span className="tb-silent">
        <VolumeX size={16} aria-hidden="true" /> Read it aloud
      </span>
    );

  const script = (text: string, reading: string) => (
    <>
      {prefs.reading_mode !== "reading" && <strong lang={scriptTag(bite.lane)}>{text}</strong>}
      {prefs.reading_mode !== "hanzi" && <span className="tb-reading">{reading}</span>}
    </>
  );

  /** For someone who reads more than they hear, the words stay hidden until they have answered by ear. */
  const soundFirst = plan?.route === "sound_first";

  const lessons = uniqueCourses([
    ...(bite.courseRefs ?? []),
    ...coursesOf(graph, bite.patternTags.map((id) => `pattern:${id}`)),
  ]);

  const scoredLane = isScored(bite.lane) ? bite.lane : null;
  const say = (phrase: Phrase, recall = false) => scoredLane && (
    <Button
      className="tb-ghost"
      onClick={() =>
        onShadow({
          lane: scoredLane,
          text: phrase.text,
          english: phrase.english,
          syllables: phrase.syllables.map((syllable) => ({ ...syllable, asrOk: true })),
          audio: phrase.audio && { ref: phrase.audio.ref, leadMs: phrase.audio.leadMs, durationMs: phrase.audio.durationMs },
          f0: phrase.f0,
          courseRefs: lessons.slice(0, 1),
          recall,
          deviceVoice: false,
          nodeIds: spokenNodeIds([], patternIdsIn(phrase.text, bite.patternTags, graph), graph),
          onProgress,
        })
      }
    >
      Say it <Mic size={18} aria-hidden="true" />
    </Button>
  );

  const course = lessons[0] && (
    <Button className="tb-text" title={lessons[0].title} onClick={() => onOpenCourseLesson(lessons[0])}>
      <BookOpen size={16} aria-hidden="true" /> Learn from course
    </Button>
  );

  function next() {
    if (index + 1 < steps.length) {
      setIndex(index + 1);
      return;
    }
    setFinished(true);
    setProbing(levels !== null);
    onFinish(scoreOf(steps, answers));
  }

  if (failed) {
    return (
      <section className="tb-player">
        <p role="alert">This clip did not load.</p>
        <Button className="sf-btn" onClick={onUnavailable}>
          Try another bite
        </Button>
        <Button className="tb-text" onClick={onClose}>
          Back to Journey
        </Button>
      </section>
    );
  }

  return (
    <section className="tb-player" aria-label={bite.title}>
      <div className="tb-player-head">
        <Button
          className="sf-icon-btn"
          aria-label="Previous step"
          disabled={index === 0 || finished}
          onClick={() => setIndex(index - 1)}
        >
          <ChevronLeft size={22} aria-hidden="true" />
        </Button>
        <h2 ref={heading} tabIndex={-1}>{bite.title}</h2>
        <Button className="sf-icon-btn" aria-label="Back to Journey" onClick={onClose}>
          <X size={20} aria-hidden="true" />
        </Button>
      </div>
      <progress max={steps.length || 1} value={finished ? steps.length : index} aria-label="Bite progress" />
      {problem && <p className="tb-problem" role="alert">{problem}</p>}
      {loading && <p role="status">Loading the clip</p>}

      {finished && probing && hasStarterContent(bite.lane) && (
        <ProbeRun lane={bite.lane} readingMode={prefs.reading_mode} onDone={() => setProbing(false)} />
      )}
      {!loading && finished && !(probing && hasStarterContent(bite.lane)) && <Receipt text={receiptText} companion={companion} onFeedback={onFeedback} onClose={onClose}>{course}</Receipt>}

      {!loading && !finished && step && (
        <div className="tb-step" key={index}>
          {index === 0 && bite.intro && <p className="tb-intro">{bite.intro}</p>}

          {step.type === "watch" && clip && (
            <video className="tb-video" src={clip.videoUrl} poster={clip.posterUrl} controls playsInline />
          )}

          {step.type === "learn" && (
            <div className="tb-phrase">
              <p className="tb-eyebrow">New phrase</p>
              {script(step.phrase.text, readingOf(step.phrase))}
              <span>{step.phrase.english}</span>
              <div className="tb-row">
                {sound(step.phrase.audio, step.phrase.english)}
                {say(step.phrase)}
              </div>
            </div>
          )}

          {step.type === "choose" && (
            <>
              <div className="tb-phrase">
                {step.cue && (
                  <p className="tb-bubble">
                    {script(step.cue.text, readingOf(step.cue))}
                    {speaker(step.cue.audio, step.cue.english)}
                  </p>
                )}
                <p className="tb-eyebrow">{step.prompt}</p>
                {step.ask === "meaning" && (
                  <>
                    {!(soundFirst && step.phrase.audio && answers[index] === undefined) && script(step.phrase.text, readingOf(step.phrase))}
                    {sound(step.phrase.audio, "the line")}
                  </>
                )}
                {step.ask === "blank" && <span>{step.phrase.english}</span>}
              </div>
              <ul className="tb-options">
                {step.options.map((option) => {
                  const answered = answers[index] !== undefined;
                  const state = !answered ? undefined : option.correct ? "right" : answers[index] === option.id ? "wrong" : "other";
                  return (
                    <li key={option.id} data-state={state}>
                      <Button
                        className="tb-option"
                        disabled={answered}
                        onClick={() => setAnswers((current) => ({ ...current, [index]: option.id }))}
                      >
                        {step.ask === "meaning" ? <strong>{option.english}</strong> : script(option.text, option.reading)}
                        {answered && step.ask === "meaning" && <span className="tb-gloss">{script(option.text, option.reading)}</span>}
                        {answered && step.ask !== "meaning" && option.english && <span className="tb-gloss">{option.english}</span>}
                        {state === "right" && <span className="tb-mark" aria-label="Correct">✓</span>}
                        {state === "wrong" && <span className="tb-mark" aria-label="Not this one">✕</span>}
                      </Button>
                      {answered && speaker(option.audio, option.english)}
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {step.type === "say" && (
            <div className="tb-phrase">
              <p className="tb-eyebrow">From memory</p>
              {step.cue && (
                <p className="tb-bubble">
                  {script(step.cue.text, readingOf(step.cue))}
                  {speaker(step.cue.audio, step.cue.english)}
                </p>
              )}
              <span>Your turn: {step.phrase.english}</span>
              {revealed[index] ? (
                <p className="tb-bubble" data-mine="true">{script(step.phrase.text, readingOf(step.phrase))}</p>
              ) : (
                <Button className="tb-text" onClick={() => setRevealed((current) => ({ ...current, [index]: true }))}>
                  Show the answer
                </Button>
              )}
              <div className="tb-row">{say(step.phrase, !revealed[index])}</div>
            </div>
          )}

          <Button className="sf-btn" disabled={step.type === "choose" && answers[index] === undefined} onClick={next}>
            {index + 1 < steps.length ? "Continue" : "Finish bite"}
          </Button>
        </div>
      )}
    </section>
  );
}

const feedbackNames: Record<BiteAnswer, string> = { again: "I'd play it again", boring: "Boring", too_easy: "Too easy", too_hard: "Too hard" };

function Feedback({ onFeedback }: Pick<BitePlayerProps, "onFeedback">) {
  const [sent, setSent] = useState<"none" | "sending" | "saved" | "failed">("none");
  const send = (value: BiteAnswer) => {
    setSent("sending");
    onFeedback(value).then(() => setSent("saved"), () => setSent("failed"));
  };
  if (sent === "saved") return <p role="status">Thanks, noted.</p>;
  return (
    <div className="tb-row" role="group" aria-label="How was it?">
      <span>How was it?</span>
      {(Object.keys(feedbackNames) as BiteAnswer[]).map((value) => (
        <Button key={value} className="tb-ghost" disabled={sent === "sending"} onClick={() => send(value)}>{feedbackNames[value]}</Button>
      ))}
      {sent === "failed" && <p role="status">That did not save. Try again.</p>}
    </div>
  );
}

function Receipt({
  text,
  companion,
  children,
  onFeedback,
  onClose,
}: {
  text: string;
  companion: AvatarId;
  onFeedback: BitePlayerProps["onFeedback"];
  children: React.ReactNode;
  onClose: () => void;
}) {
  const [status, setStatus] = useState("");

  const share = () => void shareText({ text }, "Copied. Paste it in the family chat.", "Select the text above to copy it.").then(setStatus);

  return (
    <div className="tb-receipt">
      <Avatar id={companion} mood="cheer" size={96} />
      <p className="tb-eyebrow">Nicely done</p>
      <pre>{text}</pre>
      <Feedback onFeedback={onFeedback} />
      <Button className="sf-btn" onClick={share}>
        Share with family
      </Button>
      {status && <p role="status">{status}</p>}
      {children}
      <Button className="tb-text" onClick={onClose}>
        Back to Journey
      </Button>
    </div>
  );
}
