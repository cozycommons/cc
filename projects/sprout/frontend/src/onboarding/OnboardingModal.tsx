import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog";
import { Check, ChevronLeft, Mic, Volume2 } from "lucide-react";
import type { AudiencePreset, ReadingMode } from "../../../src/contracts/words.ts";
import { getLanguage, labelOf, readingName, starterLanguages } from "../languages";
import { sproutApi, type Lane } from "../api";
import { AvatarPicker, companionOf } from "../Avatar";
import { Bubble } from "../critters/Bubble";
import { Critter, type CritterMood } from "../critters/Critter";
import { Scene } from "../critters/Scene";
import type { ShellProps } from "../shell";
import { playPhraseAudio, stopSpeaking } from "../speech";
import { Surface } from "../theme/Surface";
import { useClipAudio } from "../words/audio";
import {
  calibrate,
  readingModeOf,
  voiceRefOf,
  type Answers,
  type LaneChoice,
  type LevelInput,
} from "./calibrate";
import { content, lines, stamps } from "./content";
import { clipChecks, starterChecks, type ListenCheck } from "./listen";
import { recordPitch } from "./voice";
import "./onboarding.css";

export interface OnboardingModalProps extends Pick<ShellProps, "lane" | "prefs" | "onPrefsChange"> {
  open: boolean;
  onLaneChange: (lane: Lane) => Promise<void>;
  onSaveLevelSet: (input: LevelInput) => Promise<void>;
  onClose: () => void;
}

export function OnboardingModal(props: OnboardingModalProps) {
  const { open, prefs, onPrefsChange, onClose } = props;
  const sheet = useRef<HTMLDivElement>(null);

  async function skip() {
    stopSpeaking();
    if (!prefs.onboarding_completed) await onPrefsChange({ onboarding_completed: true });
    onClose();
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) void skip(); }}>
      <DialogBackdrop className="sf-scrim" />
      <DialogContent ref={sheet} initialFocus={() => sheet.current} className="sf-sheet ob-sheet">
        {open && <Flow {...props} onSkip={() => void skip()} />}
      </DialogContent>
    </Dialog>
  );
}

const steps = ["buddy", "lane", "who", "read", "ear", "speak", "done"] as const;
type Step = (typeof steps)[number];

const titles: Record<Step, string> = {
  buddy: "Pick a buddy",
  lane: "Pick a language",
  who: "Adult or kid?",
  read: "Which can you read?",
  ear: "What did you hear?",
  speak: "Say two things",
  done: "All set",
};

const moods: Record<Step, CritterMood> = {
  buddy: "wave",
  lane: "idle",
  who: "wave",
  read: "check",
  ear: "listen",
  speak: "listen",
  done: "cheer",
};

const comfortOptions: readonly [string, string][] = [
  ["1", "I freeze up"],
  ["2", "Single words"],
  ["3", "Short sentences"],
  ["4", "I chat away"],
];

const laneChoices: { id: LaneChoice; scenes: Lane[]; name: string; hanzi: string; note: string }[] = [
  ...starterLanguages.map((id) => ({ id, scenes: [id], name: labelOf(id), hanzi: getLanguage(id).nativeLabel, note: getLanguage(id).region })),
  { id: "both", scenes: starterLanguages, name: "Both", hanzi: starterLanguages.map((id) => getLanguage(id).nativeLabel).join(" · "), note: "Switch at the top" },
];

const audience: { id: AudiencePreset; name: string; note: string }[] = [
  { id: "adult", name: "Adult", note: "Every clip, and honest tone feedback" },
  { id: "kids", name: "Kid", note: "Games, kid-safe clips and gentle feedback" },
];

const readingModeOptions = (lane: Lane): [ReadingMode, string][] => [
  ["both", "Both"],
  ["reading", `${readingName(lane)} only`],
  ["hanzi", "Characters only"],
];

function Flow({
  lane,
  prefs: saved,
  onPrefsChange,
  onLaneChange,
  onSaveLevelSet,
  onClose,
  onSkip,
}: OnboardingModalProps & { onSkip: () => void }) {
  const [step, setStep] = useState<Step>("buddy");
  const [answers, setAnswers] = useState<Answers>({
    lane,
    preset: saved.audience_preset ?? "adult",
    read: null,
    readingMode: null,
    ear: null,
    comfort: null,
    voice: null,
    avatar: companionOf(saved),
  });
  const [readDraft, setReadDraft] = useState<boolean[]>([false, false, false, false]);
  const [earIndex, setEarIndex] = useState<0 | 1>(0);
  const [earPicks, setEarPicks] = useState<[string | null, string | null]>([null, null]);
  const [heard, setHeard] = useState<Record<number, number[]>>({});
  const [checks, setChecks] = useState<ListenCheck[] | null>(null);
  const [earChecks, setEarChecks] = useState<ListenCheck[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const audio = useClipAudio(null);
  const hush = () => {
    stopSpeaking();
    audio.stop();
  };
  const stage = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const mountedRef = useRef(false);

  const primary: Lane = answers.lane === "both" ? lane : answers.lane;
  const at = steps.indexOf(step);
  const set = (patch: Partial<Answers>) => setAnswers((current) => ({ ...current, ...patch }));
  const go = (next: Step) => {
    hush();
    setProblem(null);
    setStep(next);
  };

  useEffect(() => {
    const sheet = stage.current?.closest(".ob-sheet");
    if (sheet) sheet.scrollTop = 0;
    const side = stage.current?.nextElementSibling;
    if (side instanceof HTMLElement) side.scrollTop = 0;
    if (mountedRef.current) titleRef.current?.focus({ preventScroll: true });
    mountedRef.current = true;
  }, [step, earIndex]);

  const started = at > steps.indexOf("lane");
  useEffect(() => {
    if (!started) return;
    let active = true;
    clipChecks(primary)
      .catch(() => starterChecks(primary))
      .then((loaded) => {
        if (!active) return;
        setChecks(loaded);
        const refs = loaded.flatMap((check) => (check.audio ? [check.audio] : []));
        if (refs.length > 0) void audio.prepare(refs).catch(() => undefined);
      });
    return () => {
      active = false;
    };
  }, [started, primary, audio.prepare]);

  function pickLane(next: LaneChoice) {
    const nextPrimary: Lane = next === "both" ? lane : next;
    if (nextPrimary !== primary) {
      setChecks(null);
      setEarChecks(null);
      setReadDraft([false, false, false, false]);
      setEarIndex(0);
      setEarPicks([null, null]);
      setHeard({});
      set({ lane: next, read: null, readingMode: null, ear: null, voice: null });
    } else {
      set({ lane: next });
    }
    go("who");
  }

  function startEar() {
    setEarChecks(checks ?? starterChecks(primary));
    setEarIndex(0);
    setEarPicks([null, null]);
    go("ear");
  }

  function back() {
    if (step === "ear" && earIndex === 1) {
      hush();
      setProblem(null);
      setEarIndex(0);
      return;
    }
    if (at > 0) go(steps[at - 1]);
  }

  async function save() {
    setSaving(true);
    setProblem(null);
    try {
      const state = await sproutApi.state();
      const { levels, prefs } = calibrate(answers, state.level_profiles ?? {});
      if (answers.lane !== "both") await onLaneChange(answers.lane);
      for (const level of levels) await onSaveLevelSet(level);
      await onPrefsChange(prefs);
      onClose();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Could not save. Try again.");
      setSaving(false);
    }
  }

  const activeChecks = earChecks ?? starterChecks(primary);

  return (
    <Surface name="paper" className="ob" data-lane={primary}>
      <div ref={stage} className="ob-stage">
        <Scene lane={primary} />
        <div className="ob-buddy" data-critter={answers.avatar}>
          <Bubble lane={primary} saying={lines[primary][step]} />
          <Critter key={answers.avatar} id={answers.avatar} mood={moods[step]} />
        </div>
        {step === "done" && (
          <>
            <Confetti />
            <span className="ob-stamp" lang="zh-Hant" aria-hidden="true">{stamps[primary]}</span>
          </>
        )}
      </div>

      <div className="ob-side">
        <div className="ob-head">
          {at > 0 && (
            <Button className="sf-icon-btn" aria-label="Back" onClick={back}>
              <ChevronLeft size={24} aria-hidden="true" />
            </Button>
          )}
          <progress max={steps.length - 1} value={at} aria-label="Setup progress" />
          <Button className="ob-text" onClick={onSkip}>
            Skip
          </Button>
        </div>
        <div key={step} className="ob-step">
          <DialogTitle ref={titleRef} tabIndex={-1} className="ob-title">{titles[step]}</DialogTitle>
          {problem && <p className="ob-problem" role="alert">{problem}</p>}

          {step === "buddy" && (
            <>
              <DialogDescription className="ob-lead">They join you on every screen.</DialogDescription>
              <AvatarPicker legend="Buddies" value={answers.avatar} onPick={(avatar) => set({ avatar })} />
              <Button className="sf-btn" onClick={() => go("lane")}>
                Let's go
              </Button>
            </>
          )}

          {step === "lane" && (
            <>
              <DialogDescription className="ob-lead">Switch any time.</DialogDescription>
              <div className="ob-list">
                {laneChoices.map(({ id, scenes, name, hanzi, note }) => (
                  <Button
                    key={id}
                    className="ob-choice"
                    aria-pressed={answers.lane === id}
                    onClick={() => pickLane(id)}
                  >
                    <span className="ob-thumb">{scenes.map((scene) => <i key={scene}><Scene lane={scene} /></i>)}</span>
                    <span>
                      <strong>{name}</strong> <em lang="zh-Hant">{hanzi}</em>
                      <small>{note}</small>
                    </span>
                  </Button>
                ))}
              </div>
            </>
          )}

          {step === "who" && (
            <>
              <DialogDescription className="ob-lead">You can change this later.</DialogDescription>
              <div className="ob-pair">
                {audience.map(({ id, name, note }) => (
                  <Button
                    key={id}
                    className="ob-choice"
                    data-who={id}
                    aria-pressed={answers.preset === id}
                    onClick={() => {
                      set({ preset: id, ...(id === "kids" ? { comfort: null } : {}) });
                      go("read");
                    }}
                  >
                    <span className="ob-who"><Critter id={answers.avatar} /></span>
                    <span>
                      <strong>{name}</strong>
                      <small>{note}</small>
                    </span>
                  </Button>
                ))}
              </div>
            </>
          )}

          {step === "read" && (
            <ReadPick
              cards={content[primary].readCards}
              selected={readDraft}
              onToggle={(index) =>
                setReadDraft((current) => current.map((value, i) => (i === index ? !value : value)))
              }
              onNext={() => {
                set({ read: [...readDraft], readingMode: null });
                startEar();
              }}
              onSkipCheck={() => {
                set({ read: null, readingMode: null });
                startEar();
              }}
            />
          )}

          {step === "ear" && (
            <EarCheck
              lane={primary}
              index={earIndex}
              checks={activeChecks}
              picks={earPicks}
              play={(check) => {
                setProblem(null);
                if (check.audio) void audio.play(check.audio).catch(() => setProblem("Clip audio is not available right now."));
                else void playPhraseAudio(undefined, check.text, primary, check.rate);
              }}
              onPick={(choice) => {
                hush();
                const nextPicks: [string | null, string | null] = [earPicks[0], earPicks[1]];
                nextPicks[earIndex] = choice;
                setEarPicks(nextPicks);
                if (earIndex === 0) {
                  setEarIndex(1);
                } else {
                  set({
                    ear: {
                      slow: nextPicks[0] === activeChecks[0].english,
                      natural: nextPicks[1] === activeChecks[1].english,
                    },
                  });
                  go("speak");
                }
              }}
              onSkipCheck={() => {
                hush();
                setEarPicks([null, null]);
                setEarIndex(0);
                set({ ear: null });
                go("speak");
              }}
            />
          )}

          {step === "speak" && (
            <SpeakCheck
              lane={primary}
              heard={heard}
              comfort={answers.preset === "kids" ? undefined : answers.comfort}
              onComfort={(comfort) => set({ comfort })}
              onHeard={(nextHeard) => {
                setHeard(nextHeard);
                set({ voice: voiceRefOf(Object.values(nextHeard).flat()) });
              }}
              onNext={() => go("done")}
              onQuiet={() => {
                setHeard({});
                set({ comfort: null, voice: null });
                go("done");
              }}
            />
          )}

          {step === "done" && (
            <>
              <DialogDescription className="ob-lead">
                {answers.preset === "kids"
                  ? "Play games and daily bites on Home."
                  : "Three daily bites are ready on Home."}
              </DialogDescription>
              {answers.read && (
                <Choices
                  legend="Show me"
                  value={answers.readingMode ?? readingModeOf(answers.read)}
                  options={readingModeOptions(primary)}
                  onPick={(value) => set({ readingMode: value })}
                />
              )}
              <Button className="sf-btn" disabled={saving} onClick={() => void save()}>
                Save and start
              </Button>
            </>
          )}
        </div>
      </div>
    </Surface>
  );
}

function Confetti() {
  return (
    <span className="ob-confetti" aria-hidden="true">
      {Array.from({ length: 28 }, (_, n) => (
        <i
          key={n}
          style={{ "--x": `${(n * 37) % 100}%`, "--turn": `${(n * 67) % 360}deg`, "--wait": `${(n * 53) % 700}ms`, "--hue": (n * 47) % 360 } as CSSProperties}
        />
      ))}
    </span>
  );
}

function Choices<Value extends string>({
  legend,
  value,
  options,
  onPick,
}: {
  legend: string;
  value: Value | null;
  options: readonly (readonly [Value, string])[];
  onPick: (value: Value) => void;
}) {
  return (
    <fieldset className="ob-choices">
      <legend>{legend}</legend>
      {options.map(([id, name]) => (
        <Button key={id} className="ob-chip" aria-pressed={value === id} onClick={() => onPick(id)}>
          {name}
        </Button>
      ))}
    </fieldset>
  );
}

function ReadPick({
  cards,
  selected,
  onToggle,
  onNext,
  onSkipCheck,
}: {
  cards: readonly string[];
  selected: readonly boolean[];
  onToggle: (index: number) => void;
  onNext: () => void;
  onSkipCheck: () => void;
}) {
  const known = selected.filter(Boolean).length;
  return (
    <>
      <DialogDescription className="ob-lead">Tap the ones you know.</DialogDescription>
      <div className="ob-read-grid">
        {cards.map((card, index) => (
          <Button
            key={card}
            className="ob-read-card"
            aria-pressed={selected[index] ?? false}
            onClick={() => onToggle(index)}
          >
            <span lang="zh-Hant">{card}</span>
            {selected[index] && <Check className="ob-read-check" size={18} strokeWidth={3} aria-hidden="true" />}
          </Button>
        ))}
      </div>
      <Button className="sf-btn" onClick={onNext}>
        {known > 0 ? "Next" : "None yet"}
      </Button>
      <Button className="ob-text" onClick={onSkipCheck}>
        Skip reading check
      </Button>
    </>
  );
}

function EarCheck({
  lane,
  index,
  checks,
  picks,
  play,
  onPick,
  onSkipCheck,
}: {
  lane: Lane;
  index: 0 | 1;
  checks: readonly ListenCheck[];
  picks: readonly [string | null, string | null];
  play: (check: ListenCheck) => void;
  onPick: (choice: string) => void;
  onSkipCheck: () => void;
}) {
  const check = checks[index];
  const picked = picks[index];
  const choices = [check.english, ...check.wrong];
  const offset = (check.text.length + lane.length) % choices.length;
  const ordered = [...choices.slice(offset), ...choices.slice(0, offset)];

  return (
    <>
      <DialogDescription className="ob-lead">
        {index === 0 ? "1 of 2 · Slow" : "2 of 2 · Natural"}
      </DialogDescription>
      <Button className="ob-play" onClick={() => play(check)}>
        <Volume2 size={24} aria-hidden="true" />
        <span>{check.audio ? "Play clip" : "Play (device voice)"}</span>
      </Button>
      <div className="ob-list">
        {ordered.map((choice) => (
          <Button
            key={choice}
            className="ob-chip"
            aria-pressed={picked === choice}
            onClick={() => onPick(choice)}
          >
            {choice}
          </Button>
        ))}
      </div>
      <Button className="ob-text" onClick={onSkipCheck}>
        Skip sound check
      </Button>
    </>
  );
}

function SpeakCheck({
  lane,
  heard,
  comfort,
  onComfort,
  onHeard,
  onNext,
  onQuiet,
}: {
  lane: Lane;
  heard: Record<number, number[]>;
  comfort: number | null | undefined;
  onComfort: (comfort: number) => void;
  onHeard: (next: Record<number, number[]>) => void;
  onNext: () => void;
  onQuiet: () => void;
}) {
  const [recording, setRecording] = useState<number | null>(null);
  const [status, setStatus] = useState("");
  const life = useRef(new AbortController());

  useEffect(() => {
    const controller = new AbortController();
    life.current = controller;
    return () => controller.abort();
  }, []);

  async function record(index: number) {
    const { signal } = life.current;
    setRecording(index);
    setStatus("");
    try {
      const samples = await recordPitch(2200, signal);
      if (signal.aborted) return;
      const next = { ...heard, [index]: samples };
      onHeard(next);
      const voice = voiceRefOf(Object.values(next).flat());
      setStatus(voice ? "Got your voice." : "Too quiet. Try again closer.");
    } catch {
      setStatus("Mic unavailable. You can skip this.");
    }
    setRecording(null);
  }

  return (
    <>
      <DialogDescription className="ob-lead">
        This fits tone feedback to your voice. The recording stays on this device.
      </DialogDescription>
      <div className="ob-say-grid">
        {content[lane].say.map((phrase, i) => (
          <Button
            key={phrase}
            className="ob-play"
            aria-pressed={Boolean(heard[i])}
            disabled={recording !== null}
            onClick={() => void record(i)}
          >
            <Mic size={20} aria-hidden="true" />
            <span lang="zh-Hant">{phrase}</span>
            <small>{recording === i ? "Listening" : heard[i] ? "Recorded" : "Tap to say"}</small>
          </Button>
        ))}
      </div>
      {status && <p className="ob-lead" role="status">{status}</p>}
      {comfort !== undefined && (
        <Choices
          legend="How does speaking feel?"
          value={comfort === null ? null : String(comfort)}
          options={comfortOptions}
          onPick={(value) => onComfort(Number(value))}
        />
      )}
      <Button className="sf-btn" disabled={recording !== null} onClick={onNext}>
        Next
      </Button>
      <Button className="ob-text" onClick={onQuiet}>
        Skip voice check
      </Button>
    </>
  );
}
