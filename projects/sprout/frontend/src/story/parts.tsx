import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button } from "@ui-sdk/react/button";
import { ArrowRight, Mic, Volume2 } from "lucide-react";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import { langTag } from "../languages";
import { ContourSvg } from "../tone/ContourSvg";
import { Picture, type PictureId } from "./art/Picture";
import { syllablesOf } from "./lines";
import type { Choice, Line, Shown, StoryLane } from "./types";
import type { Ear, Heard } from "./useEar";
import type { Voice } from "./voice";

export interface Play {
  lane: StoryLane;
  prefs: UserPrefs;
  voice: Voice;
  ear: Ear;
  /** What is on the shelf so far. */
  kept: ReadonlySet<string>;
  keep: (id: string) => void;
  /** The beat whose opening lines were already started by the tap that opened it. */
  started: RefObject<string | null>;
}

const PlayContext = createContext<Play | null>(null);
export const PlayProvider = PlayContext.Provider;

export function usePlay(): Play {
  const play = useContext(PlayContext);
  if (!play) throw new Error("A story beat needs a story player around it");
  return play;
}

/** Says the opening lines once when a beat appears. */
export function useOpening(beatId: string, lines: readonly Line[], fast = false): void {
  const { voice, started } = usePlay();
  const opening = useRef(lines);
  useEffect(() => {
    if (started.current === beatId) {
      started.current = null;
      return;
    }
    if (opening.current.length > 0) void voice.say(opening.current, fast);
    return voice.stop;
  }, [beatId, fast, voice.say, voice.stop, started]);
}

export function Scene({ id, wide = false }: { id: PictureId; wide?: boolean }) {
  return (
    <div className="st-scene" data-picture={id} data-wide={wide || undefined}>
      <Picture key={id} id={id} />
    </div>
  );
}

interface LineCardProps {
  line: Line;
  /** Shows what it means. Leave it out before a guess. */
  meaning?: boolean;
  /** The syllables to draw a tune over, counted from 0. */
  marks?: readonly number[];
  /** The tones as they are said, one for each mark. */
  said?: readonly number[];
  /** The syllables the tone check heard as off. */
  off?: readonly number[];
  small?: boolean;
}

/** One line of Chinese. Tapping it says it again. */
export function LineCard({ line, meaning = false, marks, said, off, small = false }: LineCardProps) {
  const { lane, voice } = usePlay();
  const syllables = marks || off ? syllablesOf(lane, line) : null;
  let seen = -1;
  return (
    <Button
      className="st-line"
      data-speaking={voice.speaking === line.text || undefined}
      data-small={small || undefined}
      aria-label={`Play ${line.text}, ${line.reading}`}
      onClick={() => void voice.say([line])}
    >
      <Volume2 className="st-line-icon" size={22} aria-hidden="true" />
      <span className="st-line-words">
        <span className="st-han" lang={langTag(lane)}>
          {syllables
            ? Array.from(line.text).map((char, at) => {
                const index = syllables[seen + 1]?.char === char ? ++seen : -1;
                const mark = index === -1 ? -1 : (marks?.indexOf(index) ?? -1);
                return (
                  <span key={at} className="st-char" data-off={(index !== -1 && off?.includes(index)) || undefined}>
                    {mark !== -1 && <ContourSvg lane={lane} tone={said?.[mark] ?? syllables[index].tone} size="legend" />}
                    {char}
                  </span>
                );
              })
            : line.text}
        </span>
        <span className="st-reading">{line.reading}</span>
        {meaning && <span className="st-english">{line.english}</span>}
      </span>
    </Button>
  );
}

/** What happened: a few words, and the line somebody said. */
export function Outcome({ shown, meaning = true }: { shown: Shown; meaning?: boolean }) {
  return (
    <>
      {shown.line && <LineCard line={shown.line} meaning={meaning} />}
      {shown.note && <p className="st-note">{shown.note}</p>}
    </>
  );
}

interface ChoicesProps {
  choices: readonly Choice[];
  wrong?: ReadonlySet<string>;
  picked?: string | null;
  onPick: (choice: Choice) => void;
}

/** Picture answers. A wrong one shakes and fades, and the learner picks again. */
export function Choices({ choices, wrong, picked = null, onPick }: ChoicesProps) {
  const { lane } = usePlay();
  return (
    <div className="st-choices" data-count={choices.length} data-done={picked !== null || undefined}>
      {choices.map((choice) => {
        const state = picked === choice.id ? "picked" : wrong?.has(choice.id) ? "wrong" : picked ? "passed" : undefined;
        return (
          <Button
            key={choice.id}
            className="st-choice"
            data-state={state}
            aria-label={choice.name}
            aria-pressed={picked === choice.id}
            disabled={picked !== null || wrong?.has(choice.id)}
            onClick={() => onPick(choice)}
          >
            {choice.picture && <Picture id={choice.picture} />}
            {choice.word && (
              <span className="st-word">
                <span className="st-han" lang={langTag(lane)}>{choice.word.text}</span>
                <span className="st-reading">{choice.word.reading}</span>
              </span>
            )}
            {(state === "picked" || choice.word) && <span className="st-choice-name">{choice.name}</span>}
          </Button>
        );
      })}
    </div>
  );
}

export function Next({ onNext, label = "Next", quiet = false }: { onNext: () => void; label?: string; quiet?: boolean }) {
  return (
    <Button className={quiet ? "st-text" : "sf-btn st-next"} onClick={onNext}>
      {label}
      {!quiet && <ArrowRight size={20} aria-hidden="true" />}
    </Button>
  );
}

export type Said =
  | Extract<Heard, { kind: "heard" | "silent" }>
  /** There was no microphone, so the learner said it and told us. Nothing was measured. */
  | { kind: "told" }
  | { kind: "skipped" };

interface SpeakProps {
  label?: string;
  waitMs?: number;
  /** Nothing can be measured without a microphone, so the learner taps this instead. */
  toldLabel?: string;
  onSaid: (said: Said) => void;
  children?: ReactNode;
}

const WAIT_MS = 7_000;
/** A microphone that has not opened by now may never open, so the learner is offered another way on. */
const SLOW_MIC_MS = 6_000;

/** The speaking turn. There is always a way on: no microphone, silence and "not now" all move the story. */
export function Speak({ label = "Say it", waitMs = WAIT_MS, toldLabel = "I said it", onSaid, children }: SpeakProps) {
  const { ear } = usePlay();
  const meter = useRef<HTMLSpanElement>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function listen() {
    if (busy) return;
    setBusy(true);
    const heard = await ear.listen(waitMs, meter.current);
    if (!alive.current) return;
    setBusy(false);
    if (heard.kind === "heard" || heard.kind === "silent") onSaid(heard);
  }

  const waiting = busy && ear.opening;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) return setSlow(false);
    const timer = setTimeout(() => setSlow(true), SLOW_MIC_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  const told = () => {
    ear.stop();
    onSaid({ kind: "told" });
  };
  const hearing = busy && !ear.opening;
  const status = hearing ? "Listening" : busy ? "Allow the microphone" : label;
  return (
    <div className="st-speak">
      {ear.blocked ? (
        <>
          <p className="st-note">No microphone. Say it out loud.</p>
          {children ?? <Button className="sf-btn st-next" onClick={told}>{toldLabel}</Button>}
        </>
      ) : slow ? (
        <>
          <p className="st-note">The microphone is slow to open. Say it out loud.</p>
          {children ?? <Button className="sf-btn st-next" onClick={told}>{toldLabel}</Button>}
        </>
      ) : (
        <Button className="st-mic" data-listening={hearing || undefined} aria-label={status} onClick={() => void listen()}>
          <span className="st-mic-ring" ref={meter} aria-hidden="true" />
          <Mic size={34} aria-hidden="true" />
          <span className="st-mic-label">{status}</span>
        </Button>
      )}
      <Button
        className="st-text"
        onClick={() => {
          ear.stop();
          onSaid({ kind: "skipped" });
        }}
      >
        Not now
      </Button>
    </div>
  );
}
