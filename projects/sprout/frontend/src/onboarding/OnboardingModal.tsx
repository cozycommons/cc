import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog";
import { ChevronLeft, Mic, Volume2 } from "lucide-react";
import type { AudiencePreset } from "../../../src/contracts/words.ts";
import { sproutApi, type Lane } from "../api";
import { AvatarPicker, companionOf } from "../Avatar";
import { wordsApi } from "../clients/words";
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
import { content, lines, stamps, type TryWord } from "./content";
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

const steps = ["buddy", "lane", "who", "try", "read", "ear", "speak", "done"] as const;
type Step = (typeof steps)[number];

const titles: Record<Step, string> = {
  buddy: "Pick your buddy",
  lane: "What are we learning?",
  who: "Who is learning?",
  try: "Tap a word",
  read: "Can you read this?",
  ear: "What did you hear?",
  speak: "Say two things",
  done: "You are ready",
};

const moods: Record<Step, CritterMood> = {
  buddy: "wave",
  lane: "idle",
  who: "wave",
  try: "idle",
  read: "check",
  ear: "listen",
  speak: "listen",
  done: "cheer",
};

const comfortChoices = ["I freeze up", "Single words", "Short sentences", "I chat away"];

const laneChoices: { id: LaneChoice; scenes: Lane[]; name: string; hanzi: string; note: string }[] = [
  { id: "cantonese", scenes: ["cantonese"], name: "Cantonese", hanzi: "廣東話", note: "The way Hong Kong speaks" },
  { id: "mandarin", scenes: ["mandarin"], name: "Mandarin", hanzi: "國語", note: "The way Taiwan speaks" },
  { id: "both", scenes: ["cantonese", "mandarin"], name: "Both", hanzi: "廣東話 · 國語", note: "Switch at the top any time" },
];

const audience: { id: AudiencePreset; name: string; note: string }[] = [
  { id: "adult", name: "Adult", note: "Every clip, and honest tone feedback" },
  { id: "kids", name: "Kid", note: "Kid-safe clips only, and gentle feedback" },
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
  const [checks, setChecks] = useState<ListenCheck[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const audio = useClipAudio(null);
  const stage = useRef<HTMLDivElement>(null);

  const primary: Lane = answers.lane === "both" ? lane : answers.lane;
  const at = steps.indexOf(step);
  const set = (patch: Partial<Answers>) => setAnswers((current) => ({ ...current, ...patch }));
  const go = (next: Step) => {
    stopSpeaking();
    setProblem(null);
    setStep(next);
  };

  useEffect(() => {
    const sheet = stage.current?.closest(".ob-sheet");
    if (sheet) sheet.scrollTop = 0;
  }, [step]);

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
            <Button className="sf-icon-btn" aria-label="Back" onClick={() => go(steps[at - 1])}>
              <ChevronLeft size={24} aria-hidden="true" />
            </Button>
          )}
          <progress max={steps.length - 1} value={at} aria-label="Setup progress" />
          <Button className="ob-text" onClick={onSkip}>
            Skip
          </Button>
        </div>
        <div key={step} className="ob-step">
          <DialogTitle className="ob-title">{titles[step]}</DialogTitle>
          {problem && <p className="ob-problem" role="alert">{problem}</p>}

          {step === "buddy" && (
            <>
              <DialogDescription className="ob-lead">They come along on every lesson.</DialogDescription>
              <AvatarPicker legend="Buddies" value={answers.avatar} onPick={(avatar) => set({ avatar })} />
              <Button className="sf-btn" onClick={() => go("lane")}>
                Let's go
              </Button>
            </>
          )}

          {step === "lane" && (
            <>
              <DialogDescription className="ob-lead">You can change this later.</DialogDescription>
              <div className="ob-list">
                {laneChoices.map(({ id, scenes, name, hanzi, note }) => (
                  <Button
                    key={id}
                    className="ob-choice"
                    aria-pressed={answers.lane === id}
                    onClick={() => {
                      setChecks(null);
                      set({ lane: id });
                      go("who");
                    }}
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
              <DialogDescription className="ob-lead">Nothing else about you changes the lessons.</DialogDescription>
              <div className="ob-pair">
                {audience.map(({ id, name, note }) => (
                  <Button
                    key={id}
                    className="ob-choice"
                    data-who={id}
                    aria-pressed={answers.preset === id}
                    onClick={() => {
                      set({ preset: id });
                      go("try");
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

          {step === "try" && <TryIt lane={primary} onNext={() => go("read")} />}

          {step === "read" && (
            <ReadSwipe
              cards={content[primary].readCards}
              onDone={(read) => {
                set({ read, readingMode: null });
                go("ear");
              }}
            />
          )}

          {step === "ear" && (
            <EarCheck
              key={primary}
              lane={primary}
              checks={checks ?? starterChecks(primary)}
              play={(check) => {
                setProblem(null);
                if (check.audio) void audio.play(check.audio).catch(() => setProblem("Clip audio is not available right now."));
                else void playPhraseAudio(undefined, check.text, primary, check.rate);
              }}
              onDone={(ear) => {
                set({ ear });
                go("speak");
              }}
            />
          )}

          {step === "speak" && (
            <SpeakCheck
              lane={primary}
              comfort={answers.preset === "kids" ? undefined : answers.comfort}
              onComfort={(comfort) => set({ comfort })}
              onVoice={(voice) => set({ voice })}
              onNext={() => go("done")}
              onQuiet={() => {
                set({ comfort: null, voice: null });
                go("done");
              }}
            />
          )}

          {step === "done" && (
            <>
              <DialogDescription className="ob-lead">
                Your first three bites are waiting on Home. They take three minutes.
              </DialogDescription>
              {answers.read && (
                <Choices
                  legend="Show me"
                  value={answers.readingMode ?? readingModeOf(answers.read)}
                  options={[
                    ["both", "Both"],
                    ["reading", primary === "cantonese" ? "Jyutping only" : "Pinyin only"],
                    ["hanzi", "Characters only"],
                  ]}
                  onPick={(value) => set({ readingMode: value as Answers["readingMode"] })}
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

function Choices({
  legend,
  value,
  options,
  onPick,
}: {
  legend: string;
  value: string | null;
  options: [string, string][];
  onPick: (value: string) => void;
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

function TryIt({ lane, onNext }: { lane: Lane; onNext: () => void }) {
  const [picked, setPicked] = useState<TryWord | null>(null);
  const [saved, setSaved] = useState<Record<string, "saving" | "saved" | "failed">>({});
  const { sentence, english, words } = content[lane];

  async function save(word: TryWord) {
    setSaved((current) => ({ ...current, [word.word]: "saving" }));
    const ok = await wordsApi
      .save({
        lane,
        word: word.word,
        reading: word.reading,
        english: word.english,
        clip_id: "",
        line_id: "",
        word_id: "",
        line_text: sentence,
        line_english: english,
        clip_audio_ref: null,
      })
      .then(
        () => true,
        () => false,
      );
    setSaved((current) => ({ ...current, [word.word]: ok ? "saved" : "failed" }));
  }

  return (
    <>
      <DialogDescription className="ob-lead">Every word answers. Tap another to jump straight to it.</DialogDescription>
      <p className="ob-sentence" lang="zh-Hant">
        {words.map((word) => (
          <Button
            key={word.word}
            className="ob-word"
            aria-pressed={picked?.word === word.word}
            onClick={() => {
              setPicked(word);
              void playPhraseAudio(undefined, word.word, lane);
            }}
          >
            {word.word}
          </Button>
        ))}
        {sentence.at(-1)}
      </p>
      <p className="ob-lead">{english}</p>
      <div className="ob-lookup" aria-live="polite">
        {picked ? (
          <>
            <strong>{picked.reading}</strong>
            <span>{picked.english}</span>
            <div className="ob-row">
              <Button className="ob-chip" onClick={() => void playPhraseAudio(undefined, picked.word, lane)}>
                <Volume2 size={18} aria-hidden="true" /> Device voice
              </Button>
              <Button
                className="ob-chip"
                disabled={saved[picked.word] === "saving" || saved[picked.word] === "saved"}
                onClick={() => void save(picked)}
              >
                {saved[picked.word] === "saved" ? "Saved to Words" : "Save word"}
              </Button>
            </div>
            {saved[picked.word] === "failed" && <span role="alert">Could not save. Tap to try again.</span>}
          </>
        ) : (
          <span>Tap any word above</span>
        )}
      </div>
      <Button className="sf-btn" onClick={onNext}>
        Next
      </Button>
    </>
  );
}

function ReadSwipe({ cards, onDone }: { cards: string[]; onDone: (read: boolean[]) => void }) {
  const [read, setRead] = useState<boolean[]>([]);
  const startX = useRef<number | null>(null);
  const card = cards[read.length];

  function answer(known: boolean) {
    const next = [...read, known];
    if (next.length === cards.length) onDone(next);
    else setRead(next);
  }

  return (
    <>
      <DialogDescription className="ob-lead">
        Swipe right if you can read it, left if not. {read.length + 1} of {cards.length}
      </DialogDescription>
      <div
        key={card}
        className="ob-card"
        lang="zh-Hant"
        onPointerDown={(event) => {
          startX.current = event.clientX;
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerUp={(event) => {
          const moved = startX.current === null ? 0 : event.clientX - startX.current;
          startX.current = null;
          if (Math.abs(moved) > 60) answer(moved > 0);
        }}
      >
        {card}
      </div>
      <div className="ob-row">
        <Button className="ob-chip" onClick={() => answer(false)}>
          Not yet
        </Button>
        <Button className="sf-btn" onClick={() => answer(true)}>
          I can read it
        </Button>
      </div>
    </>
  );
}

function EarCheck({
  lane,
  checks,
  play,
  onDone,
}: {
  lane: Lane;
  checks: ListenCheck[];
  play: (check: ListenCheck) => void;
  onDone: (ear: Answers["ear"]) => void;
}) {
  const [shown] = useState(checks);
  const [results, setResults] = useState<boolean[]>([]);
  const check = shown[results.length];

  function answer(correct: boolean) {
    stopSpeaking();
    const next = [...results, correct];
    if (next.length === shown.length) onDone({ slow: next[0], natural: next[1] });
    else setResults(next);
  }

  const choices = [check.english, ...check.wrong];
  const offset = (check.text.length + lane.length) % choices.length;

  return (
    <>
      <DialogDescription className="ob-lead">
        {results.length === 0 ? "A slow line first." : "Now at natural speed."}
      </DialogDescription>
      <Button className="ob-play" onClick={() => play(check)}>
        <Volume2 size={28} aria-hidden="true" />
        {check.audio ? "Play clip" : "Play (device voice)"}
      </Button>
      <div className="ob-list">
        {[...choices.slice(offset), ...choices.slice(0, offset)].map((choice) => (
          <Button key={choice} className="ob-chip" onClick={() => answer(choice === check.english)}>
            {choice}
          </Button>
        ))}
      </div>
      <Button className="ob-text" onClick={() => onDone(null)}>
        I can't play sound right now
      </Button>
    </>
  );
}

function SpeakCheck({
  lane,
  comfort,
  onComfort,
  onVoice,
  onNext,
  onQuiet,
}: {
  lane: Lane;
  comfort: number | null | undefined;
  onComfort: (comfort: number) => void;
  onVoice: (voice: Answers["voice"]) => void;
  onNext: () => void;
  onQuiet: () => void;
}) {
  const [recording, setRecording] = useState<number | null>(null);
  const [heard, setHeard] = useState<Record<number, number[]>>({});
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
      const samples = await recordPitch(3000, signal);
      if (signal.aborted) return;
      const next = { ...heard, [index]: samples };
      setHeard(next);
      const voice = voiceRefOf(Object.values(next).flat());
      onVoice(voice);
      setStatus(voice ? "Got your voice." : "That was too quiet. Try again, a bit closer.");
    } catch {
      setStatus("The microphone is not available. You can carry on without it.");
    }
    setRecording(null);
  }

  return (
    <>
      <DialogDescription className="ob-lead">
        So tone feedback fits your voice. The recording stays on this device; only your pitch range is saved.
      </DialogDescription>
      <div className="ob-list">
        {content[lane].say.map((phrase, i) => (
          <Button key={phrase} className="ob-play" disabled={recording !== null} onClick={() => void record(i)}>
            <Mic size={22} aria-hidden="true" />
            <span lang="zh-Hant">{phrase}</span>
            <small>{recording === i ? "Listening" : heard[i] ? "Recorded" : "Tap, then say it"}</small>
          </Button>
        ))}
      </div>
      <p className="ob-lead" role="status">{status}</p>
      {comfort !== undefined && (
        <Choices
          legend="How does speaking feel?"
          value={comfort === null ? null : String(comfort)}
          options={comfortChoices.map((name, i) => [String(i + 1), name])}
          onPick={(value) => onComfort(Number(value))}
        />
      )}
      <Button className="sf-btn" disabled={recording !== null} onClick={onNext}>
        Next
      </Button>
      <Button className="ob-text" onClick={onQuiet}>
        I can't speak right now
      </Button>
    </>
  );
}
