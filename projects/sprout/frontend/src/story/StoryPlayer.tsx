import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog";
import { ArrowRight, X } from "lucide-react";
import type { UserPrefs } from "../../../src/contracts/words.ts";
import { Surface } from "../theme/Surface";
import { Picture } from "./art/Picture";
import { BeatView } from "./beats";
import { levels } from "./lessons";
import { LineCard, Next, PlayProvider, Scene, type Play } from "./parts";
import "./story.css";
import type { Beat, Lesson, Line, Story, StoryLane } from "./types";
import { useEar } from "./useEar";
import { useVoice } from "./voice";

export interface StoryPlayerProps {
  lesson: Lesson;
  lane: StoryLane;
  prefs: UserPrefs;
  /** What was already on this lesson's shelf. */
  shelf: readonly string[];
  onShelf: (ids: string[]) => void;
  /** The learner reached the line for tonight. */
  onFinish: () => void;
  onClose: () => void;
}

/** The lines a beat says by itself when it opens. */
export function openingOf(beat: Beat): Line[] {
  switch (beat.kind) {
    case "show":
      return beat.lines ?? [];
    case "guess":
      return beat.line ? [beat.line] : [];
    case "say":
      return beat.cue ? [beat.cue, beat.line] : [beat.line];
    case "reply":
      return [beat.cue];
    case "tune":
      return beat.tunes.map((tune) => tune.line);
    default:
      return [];
  }
}

function Shelf({ story, kept, onNext }: { story: Story; kept: ReadonlySet<string>; onNext: () => void }) {
  const { shelf } = story;
  if (!shelf) return null;
  const items = shelf.kind === "bag" ? shelf.items.filter(({ id }) => kept.has(id)) : shelf.items;
  return (
    <>
      <div className="st-talk">
        <h3 className="st-ask">{items.length === 0 ? "You left with nothing." : shelf.name}</h3>
        <ul className="st-shelf" data-kind={shelf.kind}>
          {items.map(({ id, picture, name }) => (
            <li key={id} className="st-slot" data-kept={kept.has(id) || undefined}>
              <Picture id={picture} label={kept.has(id) ? name : `${name}, not yet`} />
              <span>{name}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="st-actions">
        <Next onNext={onNext} />
      </div>
    </>
  );
}

function Tonight({ story, onClose }: { story: Story; onClose: () => void }) {
  const { tonight } = story;
  return (
    <>
      <Scene id={tonight.picture} />
      <div className="st-talk">
        <h3 className="st-tonight">Tonight</h3>
        {tonight.lines.map((line) => (
          <LineCard key={line.text} line={line} meaning small={tonight.lines.length > 1} />
        ))}
        <p className="st-note">{tonight.ask}</p>
      </div>
      <div className="st-actions">
        <Button className="sf-btn st-next" onClick={onClose}>Done</Button>
      </div>
    </>
  );
}

/** Plays one story lesson from its cover to the line for tonight. */
export function StoryPlayer({ lesson, lane, prefs, shelf, onShelf, onFinish, onClose }: StoryPlayerProps) {
  const story = useMemo(() => lesson.story(lane), [lesson, lane]);
  const voice = useVoice(lane);
  const ear = useEar();
  const started = useRef<string | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState(-1);
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set(story.shelf?.kind === "collect" ? shelf : []));

  const { beats } = story;
  const shelfAt = story.shelf ? beats.length : -2;
  const tonightAt = beats.length + (story.shelf ? 1 : 0);
  const beat = beats[step];

  const latest = useRef({ onFinish, onShelf });
  useEffect(() => {
    latest.current = { onFinish, onShelf };
  });
  useEffect(() => {
    if (step === tonightAt) latest.current.onFinish();
    if (step >= 0) stage.current?.focus({ preventScroll: true });
    stage.current?.scrollTo?.({ top: 0 });
  }, [step, tonightAt]);

  const play: Play = {
    lane,
    prefs,
    voice,
    ear,
    kept,
    started,
    keep: (id) => {
      if (kept.has(id)) return;
      const next = new Set(kept).add(id);
      setKept(next);
      latest.current.onShelf([...next]);
    },
  };

  function begin() {
    const [first] = beats;
    const opening = first ? openingOf(first) : [];
    if (first && opening.length > 0) {
      started.current = first.id;
      void voice.say(opening, first.kind === "show" && first.fast);
    }
    setStep(0);
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogBackdrop className="sf-scrim" />
      <DialogContent className="st-dialog">
        <Surface name="paper" data-lane={lane} className="st-screen" data-audience={lesson.audience}>
          <PlayProvider value={play}>
            <header className="st-head">
              <DialogClose className="sf-icon-btn" aria-label="Close story">
                <X size={22} aria-hidden="true" />
              </DialogClose>
              <progress className="st-progress" max={tonightAt + 1} value={step + 1} aria-label="How far along the story is" />
              <DialogTitle className="st-hidden">{lesson.title}</DialogTitle>
            </header>
            <div className="st-stage" ref={stage} tabIndex={-1} data-step={step === -1 ? "cover" : step === tonightAt ? "tonight" : (beat?.kind ?? "shelf")}>
              {step === -1 ? (
                <>
                  <Scene id={lesson.cover} wide />
                  <div className="st-talk">
                    <p className="st-level">
                      <Picture id={levels[lesson.level].picture} />
                      {levels[lesson.level].name}
                    </p>
                    <h2 className="st-cover-title">{lesson.title}</h2>
                    <DialogDescription className="st-hook">{lesson.hook}</DialogDescription>
                  </div>
                  <div className="st-actions">
                    <Button className="sf-btn st-next" autoFocus onClick={begin}>
                      Play
                      <ArrowRight size={20} aria-hidden="true" />
                    </Button>
                    <p className="st-meta">
                      About {lesson.minutes} minutes{lesson.audience === "child" ? ". For a child and a grown-up." : ". Sound on."}
                    </p>
                  </div>
                </>
              ) : beat ? (
                <BeatView key={beat.id} beat={beat} onNext={() => setStep(step + 1)} />
              ) : step === shelfAt ? (
                <Shelf story={story} kept={kept} onNext={() => setStep(step + 1)} />
              ) : (
                <Tonight story={story} onClose={onClose} />
              )}
            </div>
          </PlayProvider>
        </Surface>
      </DialogContent>
    </Dialog>
  );
}
