import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@ui-sdk/react/button";
import { Check, ChevronLeft, Mic, Volume2 } from "lucide-react";
import type { CurriculumDialogue, CurriculumManifest, CurriculumPhrase, CurriculumRoleplay } from "../../../src/contracts/curriculum.ts";
import type { FridgeLibraryItem } from "../api";
import { getLanguage, languageFromTag } from "../languages";
import { sayRequest } from "../lesson/drill";
import type { ShellProps } from "../shell";
import "../table/table.css";
import { useClipAudio } from "../words/audio";
import { loadCurriculum, screensOf, type LoadedCurriculum, type Screen } from "./load";

interface CurriculumShelfProps extends Pick<ShellProps, "onShadow"> {
  library: FridgeLibraryItem;
  userId: string | null;
  completedLessons: readonly string[];
  onToggleLessonDone: (lessonId: string, courseId: string, completed: boolean) => Promise<void>;
}

type LineView = (phrase: CurriculumPhrase, mine?: boolean) => ReactNode;

export function CurriculumShelf({ library, userId, completedLessons, onToggleLessonDone, onShadow }: CurriculumShelfProps) {
  const [loaded, setLoaded] = useState<LoadedCurriculum | "failed" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [lessonId, setLessonId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoaded(null);
    loadCurriculum(library, userId).then((next) => active && setLoaded(next), () => active && setLoaded("failed"));
    return () => void (active = false);
  }, [library.library_id, library.label, userId, attempt]);

  if (loaded === null) return <p className="sf-loading" role="status">Loading your lessons</p>;
  if (loaded === "failed") {
    return <p className="sf-offline" role="status">Your lessons did not load. <Button onClick={() => setAttempt(attempt + 1)}>Try again</Button></p>;
  }

  const { curriculum, libraryId, stale } = loaded;
  const doneId = (id: string) => `${curriculum.id}/${id}`;
  const lesson = curriculum.lessons.find(({ id }) => id === lessonId);
  if (lesson) {
    return (
      <LessonPlayer
        key={lesson.id} curriculum={curriculum} lesson={lesson} library={{ ...library, library_id: libraryId }} onShadow={onShadow}
        onDone={() => onToggleLessonDone(doneId(lesson.id), curriculum.id, true)} onClose={() => setLessonId(null)}
      />
    );
  }
  return (
    <section className="sp-stack" aria-labelledby="curriculum-title">
      <h2 id="curriculum-title">{curriculum.title}</h2>
      {stale && <p className="sf-offline" role="status">The newest lessons did not load, so these are the last ones that did.</p>}
      {curriculum.arcs.map((arc) => (
        <section key={arc.id} className="sf-more-card" aria-labelledby={`arc-${arc.id}`}>
          <h3 id={`arc-${arc.id}`}>{arc.title}</h3><p>{arc.goal}</p>
          <div className="tb-row">
            {curriculum.lessons.filter(({ id }) => arc.lessonIds.includes(id)).map(({ id, title, minutes }) => (
              <Button key={id} className="tb-ghost" onClick={() => setLessonId(id)}>
                {completedLessons.includes(doneId(id)) && <Check size={16} aria-label="Finished" />} {title} · {minutes} min
              </Button>
            ))}
          </div>
        </section>
      ))}
    </section>
  );
}

interface LessonPlayerProps extends Pick<ShellProps, "onShadow"> {
  curriculum: CurriculumManifest; lesson: CurriculumManifest["lessons"][number]; library: FridgeLibraryItem;
  onDone: () => Promise<void>; onClose: () => void;
}

function LessonPlayer({ curriculum, lesson, library, onShadow, onDone, onClose }: LessonPlayerProps) {
  const [index, setIndex] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const audio = useClipAudio(library);
  const heading = useRef<HTMLHeadingElement>(null);
  const screens = useMemo(() => screensOf(curriculum, lesson.id), [curriculum, lesson.id]);
  const names = useMemo(() => new Map(curriculum.characters.map(({ id, name }) => [id, name])), [curriculum]);
  const screen = screens[index];
  const { code, speech } = curriculum.language;
  const known = languageFromTag(code);
  const dir = known ? getLanguage(known).direction : "auto";
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);

  const line: LineView = (phrase, mine = false) => {
    const sound = phrase.audio;
    const request = speech && sayRequest(
      speech.lane, { ...phrase, simplified: phrase.text, audio: sound && { path: sound.path, ms: sound.durationMs, coach: false } },
      library.label, () => undefined,
    );
    const play = () => void audio.play({ label: library.label, path: sound!.path }).catch(() => setProblem("Audio is not available right now."));
    const say = () => request && onShadow({ ...request, audio: request.audio && { ...request.audio, libraryId: library.library_id } });
    return (
      <div className="tb-phrase" data-mine={mine}>
        <strong lang={code} dir={dir}>{phrase.text}</strong>
        {phrase.reading && <span className="tb-reading">{phrase.reading}</span>}
        <span>{phrase.english}</span>
        <div className="tb-row">
          {sound && <Button className="sf-icon-btn" aria-label={`Play ${phrase.english}`} onClick={play}><Volume2 size={20} aria-hidden="true" /></Button>}
          {request && <Button className="tb-ghost" onClick={say}>Say it <Mic size={18} aria-hidden="true" /></Button>}
        </div>
      </div>
    );
  };

  const last = index + 1 >= screens.length;
  const next = () => (last ? void onDone().then(onClose, () => setProblem("That did not save. Try again.")) : setIndex(index + 1));

  return (
    <section className="tb-player" aria-label={lesson.title}>
      <div className="tb-player-head">
        <Button className="sf-icon-btn" aria-label="Back to lessons" onClick={onClose}><ChevronLeft size={22} aria-hidden="true" /></Button>
        <h2 ref={heading} tabIndex={-1}>{lesson.title}</h2>
      </div>
      <progress max={screens.length} value={index} aria-label="Lesson progress" />
      {index === 0 && <p className="tb-intro">{lesson.intro}</p>}
      {problem && <p className="tb-problem" role="alert">{problem}</p>}
      <div className="tb-step" key={index}>{drawScreen(screen, line, names)}</div>
      <Button className="sf-btn" onClick={next}>{last ? "Finish lesson" : "Continue"}</Button>
    </section>
  );
}

function drawScreen(screen: Screen, line: LineView, names: ReadonlyMap<string, string>): ReactNode {
  if (screen.kind === "dialogue") return <Dialogue dialogue={screen.dialogue} line={line} names={names} />;
  if (screen.kind === "roleplay") return <Roleplay roleplay={screen.roleplay} line={line} names={names} />;
  const { title, note, phrases } = screen.pack;
  return <><h3>{title}</h3>{note && <p>{note}</p>}{phrases.map((phrase) => <div key={phrase.id}>{line(phrase)}</div>)}</>;
}

interface TalkProps { line: LineView; names: ReadonlyMap<string, string> }

function Dialogue({ dialogue, line, names }: TalkProps & { dialogue: CurriculumDialogue }) {
  const [at, setAt] = useState(dialogue.start);
  const { speaker, line: said, choices, next } = dialogue.nodes.find(({ id }) => id === at)!;
  return (
    <>
      <h3>{dialogue.title}</h3>
      <p className="tb-eyebrow">{names.get(speaker)}</p>
      {line(said)}
      {choices.length > 0 ? (
        <ul className="tb-options" aria-label="Your answer">
          {choices.map((choice) => (
            <li key={choice.line.id}><Button className="tb-option" onClick={() => setAt(choice.next)}>
              <strong>{choice.line.text}</strong> <span className="tb-gloss">{choice.line.english}</span>
            </Button></li>
          ))}
        </ul>
      ) : (
        <Button className="tb-ghost" onClick={() => setAt(next ?? dialogue.start)}>{next ? "Go on" : "Start over"}</Button>
      )}
    </>
  );
}

function Roleplay({ roleplay, line, names }: TalkProps & { roleplay: CurriculumRoleplay }) {
  const [shown, setShown] = useState<ReadonlySet<number>>(new Set());
  return (
    <>
      <h3>{roleplay.title}</h3><p>{roleplay.scene}</p>
      {roleplay.turns.map((turn, i) => {
        const mine = turn.speaker === roleplay.learner;
        return (
          <div key={turn.line.id}>
            <p className="tb-eyebrow">{mine ? "Your turn" : names.get(turn.speaker)}</p>
            {mine && !shown.has(i) ? (
              <div className="tb-phrase">
                <span>{turn.hint ?? turn.line.english}</span>
                <Button className="tb-text" onClick={() => setShown(new Set([...shown, i]))}>Show the line</Button>
              </div>
            ) : line(turn.line, mine)}
          </div>
        );
      })}
    </>
  );
}
