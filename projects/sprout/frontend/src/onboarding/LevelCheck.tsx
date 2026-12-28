import { useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { DialogTitle } from "@ui-sdk/react/dialog";
import { Volume2 } from "lucide-react";
import { lineIds, type Background, type CheckInput, type LaneLevels, type Line, type LineNote, type LineResult, type Player } from "../../../src/contracts/levels.ts";
import type { UserPrefsPatch, VoiceRef } from "../../../src/contracts/words.ts";
import { earResult, eyesResult, mouthResult, notChecked, startEar, tuneResult, type Cut } from "../../../src/levels/check.ts";
import { levelName, planOf, readingModeFor, sentenceFor, type Levels } from "../../../src/levels/start.ts";
import { companionOf } from "../Avatar";
import { Critter } from "../critters/Critter";
import { Scene } from "../critters/Scene";
import { getLanguage, labelOf, starterLanguages, type StarterLanguage } from "../languages";
import type { ShellProps } from "../shell";
import { canSpeak } from "../speech";
import { soloDay } from "../table/solo";
import { Surface } from "../theme/Surface";
import { useClock, useIdle } from "./clock";
import { voiceRefOf } from "./hear";
import { checkIsRecorded } from "./items";
import { openListener, type Listener } from "./listener";
import { useNarrator } from "./narrator";
import { Ask, ChildMouthPart, EarPart, EyesPart, MouthPart, NotSure, PictureCard, TunePart } from "./parts";
import { levelPicture, Picture, type PictureId } from "./pictures";

export interface LevelCheckProps extends Pick<ShellProps, "lane" | "prefs" | "onPrefsChange"> {
  onLaneChange: (lane: StarterLanguage) => Promise<void>;
  onSaveCheck: (input: CheckInput) => Promise<LaneLevels>;
  /** Closes without a result. */
  onLeave: () => void;
  /** Closes a saved result and opens the first thing to do. */
  onStart: () => void;
}

type Step = "who" | "age" | "lane" | "background" | "beside" | "ear" | "mic" | "mouth" | "quiet" | "tune" | "eyes" | "done";
const setupSteps: readonly Step[] = ["who", "age", "lane", "background"];

const players: readonly { id: Player; picture: PictureId; label: string }[] = [
  { id: "adult", picture: "grown-up", label: "A grown-up" },
  { id: "child", picture: "with-child", label: "A child with a grown-up" },
  { id: "several", picture: "several", label: "Several of us" },
];
const backgrounds: readonly { id: Background; picture: PictureId; label: string }[] = [
  { id: "a_lot", picture: "spoken-a-lot", label: "Yes, a lot" },
  { id: "a_little", picture: "spoken-a-little", label: "A little, or I studied it" },
  { id: "none", picture: "not-spoken", label: "No" },
];

const asks = {
  who: "Who is holding the phone?",
  age: "Is your child four yet?",
  lane: "Which one do you want to speak?",
  background: "Did people speak it around you when you were small?",
  beside: "Grown-up, please don't help. Laugh as much as you like.",
  mic: "Can I listen to you talk?",
  quiet: "No need to talk now. We'll start with a quiet one.",
} as const satisfies Partial<Record<Step, string>>;
type SpokenStep = keyof typeof asks;
const isSpoken = (step: Step): step is SpokenStep => step in asks;

const CHILD_PUPPET = "calico-cat";
const ASK_AGAIN_SETUP_MS = 10_000;

export function LevelCheck({ lane: current, prefs, onPrefsChange, onLaneChange, onSaveCheck, onLeave, onStart }: LevelCheckProps) {
  const [step, setStep] = useState<Step>("who");
  const [player, setPlayer] = useState<Player>("adult");
  const [lane, setLane] = useState(current);
  const [background, setBackground] = useState<Background>("unasked");
  const [speaksOther, setSpeaksOther] = useState(false);
  const [started, setStarted] = useState(false);
  const [cut, setCut] = useState<Cut>(null);
  const [noSound, setNoSound] = useState(false);
  const [asking, setAsking] = useState(false);
  const [listener, setListener] = useState<Listener | null>(null);
  const [lines, setLines] = useState<Partial<Levels>>({});
  const [voiceRef, setVoiceRef] = useState<VoiceRef | null>(null);
  const hz = useRef<number[]>([]);
  const mic = useRef<Listener | null>(null);
  const here = useRef(true);
  const title = useRef<HTMLHeadingElement>(null);
  const clock = useClock(started && step !== "done", () => (setupSteps.includes(step) ? undefined : stop("timed_out")));
  const { tell, hush } = useNarrator(lane);
  const child = player === "child";
  const other = starterLanguages.find((id) => id !== lane) ?? lane;

  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
      mic.current?.close();
    };
  }, []);

  useEffect(() => {
    title.current?.focus({ preventScroll: true });
    if (!isSpoken(step)) return;
    tell(async (voice) => {
      await voice.english(asks[step]);
      if (step === "lane") {
        for (const id of starterLanguages) await voice.hello(id);
      }
      if (step === "quiet") {
        await voice.wait(500);
        setStep(noSound ? "eyes" : "tune");
      }
    });
    // The voice asks once for each screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, tell]);
  const askAgain = () => {
    if (isSpoken(step)) tell((voice) => voice.english(asks[step]));
  };
  useIdle(isSpoken(step) && step !== "quiet", ASK_AGAIN_SETUP_MS, step, askAgain);

  function go(next: Step) {
    hush();
    setStarted(true);
    setStep(next);
  }

  /** Lines that were not reached say why, and nothing about the learner. */
  function finish(known: Partial<Levels>, why: LineNote) {
    mic.current?.close();
    const rest = notChecked(why);
    const all: Levels = { ear: known.ear ?? rest, mouth: known.mouth ?? rest, tune: known.tune ?? rest, eyes: known.eyes ?? rest };
    if (why === "stopped" && lineIds.every((id) => all[id].source === "unknown")) return onLeave();
    setLines(all);
    setVoiceRef(voiceRefOf(hz.current));
    go("done");
  }

  function keep(line: Line, result: LineResult, ended: Cut, next: Step) {
    const known = { ...lines, [line]: result };
    setLines(known);
    if (ended === "stopped" || cut) return finish(known, cut ?? "stopped");
    if (next === "done") return finish(known, "skipped");
    // Nothing after this listens, so the microphone light goes off now.
    if (next === "eyes") mic.current?.close();
    go(next);
  }

  function stop(why: "stopped" | "timed_out") {
    if (step === "done" || setupSteps.includes(step)) return onLeave();
    if (step === "beside" || step === "mic" || step === "quiet") return finish(lines, why);
    setCut(why);
  }

  function pickPlayer(next: Player) {
    setPlayer(next);
    if (next === "child") return go("age");
    go("lane");
  }

  async function pickLane(next: StarterLanguage, tooYoung = young) {
    setLane(next);
    setStarted(true);
    if (tooYoung) return finish({}, "too_young");
    const spoken = checkIsRecorded(next) || (await canSpeak(next));
    if (!here.current) return;
    setNoSound(!spoken);
    go(child ? "beside" : "background");
  }
  const [young, setYoung] = useState(false);

  function startParts(quiet = noSound) {
    if (!quiet) return go("ear");
    const silent = notChecked("no_sound");
    setLines({ ear: silent, tune: silent });
    go(child ? "mouth" : "mic");
  }

  const ear = lines.ear ?? notChecked("skipped");
  const afterMouth = (mouth: LineResult, ended: Cut) => {
    const isQuiet = mouth.source === "unknown" && mouth.level > 0;
    keep("mouth", mouth, ended, !child && isQuiet ? "quiet" : noSound ? (child ? "done" : "eyes") : "tune");
  };
  const refuse = () =>
    afterMouth(mouthResult({ player, state: { at: 1, top: 1, best: 0, step: null, asked: 0, most: 1, done: false }, ear, silentAtFirst: false, cut: "no_microphone" }), null);

  async function listen() {
    hush();
    setAsking(true);
    try {
      const opened = await openListener();
      if (!here.current) return opened.close();
      mic.current = opened;
      setListener(opened);
      go("mouth");
    } catch {
      if (here.current) refuse();
    } finally {
      if (here.current) setAsking(false);
    }
  }

  const partCut: Cut = cut ?? (noSound && step === "ear" ? "no_sound" : null);
  const part = { lane, clock, cut: partCut };

  return (
    <Surface name="paper" className="lc" data-lane={lane} data-step={step}>
      <DialogTitle ref={title} tabIndex={-1} className="lc-title">Find where to start</DialogTitle>
      {step !== "done" && (
        <div className="lc-head">
          <span className="lc-puppet"><Critter id={child ? CHILD_PUPPET : companionOf(prefs)} mood={step === "mouth" || step === "ear" ? "listen" : "wave"} /></span>
          {step === "ear" && !noSound && (
            <Button className="lc-text" onClick={() => setNoSound(true)}>No sound?</Button>
          )}
          <Button className="lc-text" onClick={() => stop("stopped")}>{setupSteps.includes(step) ? "Skip for now" : "Stop here"}</Button>
        </div>
      )}

      <div key={step} className="lc-body">
        {step === "who" && (
          <>
            <Ask onAgain={askAgain}>{asks.who}</Ask>
            <div className="lc-list">
              {players.map(({ id, picture, label }) => <PictureCard key={id} picture={picture} label={label} shown onClick={() => pickPlayer(id)} />)}
            </div>
          </>
        )}

        {step === "age" && (
          <>
            <Ask onAgain={askAgain}>{asks.age}</Ask>
            <div className="lc-grid" data-pair>
              <PictureCard picture="four-up" label="Four or older" shown onClick={() => { setYoung(false); go("lane"); }} />
              <PictureCard picture="under-four" label="Not yet" shown onClick={() => { setYoung(true); go("lane"); }} />
            </div>
          </>
        )}

        {step === "lane" && (
          <>
            <Ask onAgain={askAgain}>{asks.lane}</Ask>
            {player === "several" && <p className="lc-note">One at a time. You go first.</p>}
            <div className="lc-list">
              {starterLanguages.map((id) => (
                <Button key={id} className="lc-card lc-lane" onClick={() => void pickLane(id)}>
                  <span className="lc-place"><Scene lane={id} /></span>
                  <span>{labelOf(id)} <em lang="zh-Hant">{getLanguage(id).nativeLabel}</em></span>
                </Button>
              ))}
            </div>
          </>
        )}

        {step === "background" && (
          <>
            <Ask onAgain={askAgain}>{asks.background}</Ask>
            <div className="lc-list">
              {backgrounds.map(({ id, picture, label }) => (
                <PictureCard key={id} picture={picture} label={label} shown onClick={() => { setBackground(id); startParts(); }} />
              ))}
            </div>
            <label className="lc-tick">
              <input type="checkbox" checked={speaksOther} onChange={(event) => setSpeaksOther(event.target.checked)} />
              I already speak {labelOf(other)}
            </label>
          </>
        )}

        {step === "beside" && (
          <>
            <Ask onAgain={askAgain}>{asks.beside}</Ask>
            <div className="lc-stage" data-big><Picture id="with-child" /></div>
            <div className="lc-foot"><Button className="sf-btn" onClick={() => startParts()}>Ready</Button></div>
          </>
        )}

        {step === "ear" && (
          <EarPart
            {...part}
            child={child}
            start={startEar({ player, background })}
            onEnd={(state, ended) => {
              if (ended === "no_sound") return startParts(true);
              keep("ear", earResult(state, ended), ended, child ? "mouth" : "mic");
            }}
          />
        )}

        {step === "mic" && (
          <>
            <Ask onAgain={askAgain}>{asks.mic}</Ask>
            <div className="lc-stage" data-big><Picture id="microphone" /></div>
            <p className="lc-note">
              {noSound && `This device can't say ${labelOf(lane)}, so we left out the listening part. `}
              The recording stays on this device.
            </p>
            <div className="lc-foot">
              <Button className="sf-btn" disabled={asking} onClick={() => void listen()}>Yes</Button>
              <NotSure onClick={refuse}>Not now</NotSure>
            </div>
          </>
        )}

        {step === "mouth" && child && (
          <ChildMouthPart
            {...part}
            hasVoice={!noSound}
            onEnd={(state, ended) => afterMouth(mouthResult({ player, state, ear, silentAtFirst: false, cut: ended }), ended)}
          />
        )}
        {step === "mouth" && !child && listener && (
          <MouthPart
            {...part}
            ear={ear.level}
            listener={listener}
            hasVoice={!noSound}
            onEnd={({ state, silentAtFirst, cut: ended, hz: said }) => {
              hz.current.push(...said);
              if (ended === "no_microphone") setListener(null);
              afterMouth(mouthResult({ player, state, ear, silentAtFirst, cut: ended }), ended);
            }}
          />
        )}

        {step === "quiet" && (
          <>
            <Ask>{asks.quiet}</Ask>
            <div className="lc-stage" data-big><Picture id="not-spoken" /></div>
          </>
        )}

        {step === "tune" && (
          <TunePart
            {...part}
            player={player}
            listener={listener}
            onEnd={(state, copied, ended, said) => {
              hz.current.push(...said);
              keep("tune", tuneResult(state, copied, ended), ended, child ? "done" : "eyes");
            }}
          />
        )}

        {step === "eyes" && <EyesPart {...part} onEnd={(state, ended) => keep("eyes", eyesResult(state, ended), ended, "done")} />}

        {step === "done" && (
          <Result
            lane={lane}
            input={{
              lane,
              day: soloDay(),
              player,
              background,
              speaks_other: speaksOther,
              lines: fill(lines),
            }}
            voiceRef={voiceRef}
            onLaneChange={onLaneChange}
            onSaveCheck={onSaveCheck}
            onPrefsChange={onPrefsChange}
            onStart={onStart}
          />
        )}
      </div>
    </Surface>
  );
}

const fill = (lines: Partial<Levels>): Levels => {
  const rest = notChecked("skipped");
  return { ear: lines.ear ?? rest, mouth: lines.mouth ?? rest, tune: lines.tune ?? rest, eyes: lines.eyes ?? rest };
};

interface ResultProps extends Pick<LevelCheckProps, "lane" | "onLaneChange" | "onSaveCheck" | "onPrefsChange"> {
  input: CheckInput;
  voiceRef: VoiceRef | null;
  onStart: () => void;
}

function prefsAfter({ player, speaks_other, lines }: CheckInput, voiceRef: VoiceRef | null): UserPrefsPatch {
  const child = player === "child";
  const reading = child ? null : readingModeFor(lines.eyes, speaks_other);
  return {
    audience_preset: child ? "kids" : "adult",
    onboarding_completed: true,
    ...(child ? { strictness: "gentle" as const } : {}),
    ...(reading ? { reading_mode: reading } : {}),
    ...(voiceRef ? { voice_ref: voiceRef } : {}),
  };
}

const CAN = "Here is what you can already do with people.";
const START = "Here is where we start.";

/** One picture, one sentence, one button. A retake keeps lines it did not reach, so the saved lines are shown. */
function Result({ lane, input, voiceRef, onLaneChange, onSaveCheck, onPrefsChange, onStart }: ResultProps) {
  const [first] = useState(input);
  const [saved, setSaved] = useState<Levels | null>(null);
  const [problem, setProblem] = useState(false);
  const { tell } = useNarrator(lane);
  const busy = useRef(false);

  async function save() {
    if (busy.current) return;
    busy.current = true;
    setProblem(false);
    try {
      await onLaneChange(lane);
      const { lines } = await onSaveCheck(first);
      await onPrefsChange(prefsAfter(first, voiceRef));
      setSaved(lines);
    } catch {
      setProblem(true);
    }
    busy.current = false;
  }
  useEffect(() => {
    void save();
    // The result saves once, when it arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const shown = saved ?? first.lines;
  const level = shown.mouth.source === "unknown" ? 0 : shown.mouth.level;
  const sentence = sentenceFor(shown, planOf(shown, first));
  useEffect(() => {
    if (saved) {
      tell(async (voice) => {
        await voice.english(level > 0 ? CAN : "");
        await voice.english(sentence);
        await voice.english(START);
      });
    }
    // Said once, when the result is safe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved, tell]);

  if (!saved && !problem) return <p className="lc-ask" role="status">One moment</p>;
  return (
    <>
      <div className="lc-stage" data-big><Picture id={levelPicture(level)} /></div>
      <h2 className="lc-level">{levelName(level)}</h2>
      {problem ? (
        <p className="lc-ask" role="alert">This did not save. Your answers are still here.</p>
      ) : (
        <p className="lc-ask">{sentence}</p>
      )}
      <div className="lc-foot">
        {problem ? <Button className="sf-btn" onClick={() => void save()}>Try again</Button> : <Button className="sf-btn" onClick={onStart}>Start here</Button>}
      </div>
    </>
  );
}
