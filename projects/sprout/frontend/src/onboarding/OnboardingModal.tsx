import { useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/react/dialog";
import { Mic, Volume2 } from "lucide-react";
import { sproutApi, type Lane } from "../api";
import { Avatar, AvatarPicker, companionOf } from "../Avatar";
import { wordsApi } from "../clients/words";
import type { ShellProps } from "../shell";
import { playPhraseAudio, stopSpeaking } from "../speech";
import { Surface } from "../theme/Surface";
import { useClipAudio } from "../words/audio";
import {
  calibrate,
  presetNames,
  readingModeOf,
  voiceRefOf,
  type Answers,
  type LaneChoice,
  type LevelInput,
} from "./calibrate";
import { content, type TryWord } from "./content";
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
      <DialogContent ref={sheet} initialFocus={() => sheet.current} className="sf-sheet">
        <Surface name="paper" className="sf-sheet-body ob">
          {open && <Flow {...props} onSkip={() => void skip()} />}
        </Surface>
      </DialogContent>
    </Dialog>
  );
}

const steps = ["vibe", "try", "read", "ear", "speak", "done"] as const;
type Step = (typeof steps)[number];

const titles: Record<Step, string> = {
  vibe: "Make Sprout yours",
  try: "Try it: tap a word",
  read: "Can you read this?",
  ear: "What did you hear?",
  speak: "Say two things",
  done: "All set",
};

const comfortChoices = ["I freeze up", "Single words", "Short sentences", "I chat away"];

function Flow({
  lane,
  prefs: saved,
  onPrefsChange,
  onLaneChange,
  onSaveLevelSet,
  onClose,
  onSkip,
}: OnboardingModalProps & { onSkip: () => void }) {
  const [step, setStep] = useState<Step>("vibe");
  const [answers, setAnswers] = useState<Answers>({
    lane,
    preset: saved.audience_preset ?? "casual",
    read: null,
    readingMode: null,
    ear: null,
    comfort: null,
    strictness: saved.onboarding_completed ? saved.strictness : null,
    voice: null,
    avatar: companionOf(saved),
  });
  const [checks, setChecks] = useState<ListenCheck[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const audio = useClipAudio(null);

  const primary: Lane = answers.lane === "both" ? lane : answers.lane;
  const set = (patch: Partial<Answers>) => setAnswers((current) => ({ ...current, ...patch }));
  const go = (next: Step) => {
    stopSpeaking();
    setProblem(null);
    setStep(next);
  };

  const started = step !== "vibe";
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
    <>
      <div className="ob-head">
        <progress max={steps.length - 1} value={steps.indexOf(step)} aria-label="Setup progress" />
        <Button className="ob-text" onClick={onSkip}>
          Skip
        </Button>
      </div>
      <DialogTitle className="ob-title">{titles[step]}</DialogTitle>
      {problem && <p className="ob-problem" role="alert">{problem}</p>}

      {step === "vibe" && (
        <>
          <Avatar id={answers.avatar} size={96} />
          <DialogDescription className="ob-lead">Sixty seconds. You can redo it any time.</DialogDescription>
          <Choices
            legend="Language"
            value={answers.lane}
            options={[
              ["cantonese", "Cantonese"],
              ["mandarin", "Mandarin"],
              ["both", "Both"],
            ]}
            onPick={(value) => {
              setChecks(null);
              set({ lane: value as LaneChoice });
            }}
          />
          <Choices
            legend="Which sounds like you?"
            value={answers.preset}
            options={Object.entries(presetNames)}
            onPick={(value) => set({ preset: value as Answers["preset"] })}
          />
          <AvatarPicker legend="Pick your travel buddy" value={answers.avatar} onPick={(avatar) => set({ avatar })} />
          <Button className="sf-btn" onClick={() => go("try")}>
            Start
          </Button>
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
          comfort={answers.comfort}
          strictness={answers.strictness}
          onComfort={(comfort) => set({ comfort })}
          onStrictness={(strictness) => set({ strictness })}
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
          <Avatar id={answers.avatar} mood="cheer" size={128} />
          <DialogDescription className="ob-lead">
            {presetNames[answers.preset]}. Change any of this later with Check my level.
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
    </>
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
  strictness,
  onComfort,
  onStrictness,
  onVoice,
  onNext,
  onQuiet,
}: {
  lane: Lane;
  comfort: number | null;
  strictness: Answers["strictness"];
  onComfort: (comfort: number) => void;
  onStrictness: (strictness: Answers["strictness"]) => void;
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
      <Choices
        legend="How does speaking feel?"
        value={comfort === null ? null : String(comfort)}
        options={comfortChoices.map((name, i) => [String(i + 1), name])}
        onPick={(value) => onComfort(Number(value))}
      />
      <Choices
        legend="How strict should tone feedback be?"
        value={strictness}
        options={[
          ["gentle", "Gentle"],
          ["normal", "Normal"],
          ["strict", "Strict"],
        ]}
        onPick={(value) => onStrictness(value as Answers["strictness"])}
      />
      <Button className="sf-btn" disabled={recording !== null} onClick={onNext}>
        Next
      </Button>
      <Button className="ob-text" onClick={onQuiet}>
        I can't speak right now
      </Button>
    </>
  );
}
