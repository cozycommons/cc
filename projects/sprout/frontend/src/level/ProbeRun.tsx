import { useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Mic, Volume2 } from "lucide-react";
import { sceneIsPassed, type Face } from "../../../src/levels/check.ts";
import { ANSWER_WITHIN_MS } from "../../../src/levels/week.ts";
import type { ReadingMode } from "../../../src/contracts/words.ts";
import { langTag, type StarterLanguage } from "../languages";
import { countSyllables } from "../onboarding/hear";
import { items, type TuneWord } from "../onboarding/items";
import { openListener } from "../onboarding/listener";
import { Picture } from "../onboarding/pictures";
import { speakPhrase, stopSpeaking, voicesFor } from "../speech";
import { sayLine } from "../spokenLines";
import { probesFor, type Probe } from "./probes";
import { useLevels } from "./useLevels";
import "./level.css";

const MOST = 2;
/** About as many syllables as the check asks for, next to its model answers. */
const SHARE_SAID = 0.6;

async function microphoneAllowed(): Promise<boolean> {
  try {
    return (await navigator.permissions.query({ name: "microphone" as PermissionName })).state === "granted";
  } catch {
    return false;
  }
}

interface ProbeRunProps {
  lane: StarterLanguage;
  readingMode: ReadingMode;
  onDone: () => void;
}

/** One or two items from above and below the learner's level. They look like any other, and nothing says why they are here. */
export function ProbeRun({ lane, readingMode, onDone }: ProbeRunProps) {
  const { levels, day, report } = useLevels();
  const [probes, setProbes] = useState<Probe[] | null>(null);
  const [at, setAt] = useState(0);
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => {
    let here = true;
    void microphoneAllowed().then((speak) => {
      if (!here) return;
      const picked = levels ? probesFor(levels, lane, day, { hear: voicesFor(lane).length > 0, speak }, MOST) : [];
      if (picked.length === 0) done.current();
      else setProbes(picked);
    });
    return () => {
      here = false;
      stopSpeaking();
    };
    // Picked once. An answer changes the levels, and must not change what is on screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const probe = probes?.[at];
  if (!probe) return null;
  const next = () => (at + 1 < probes.length ? setAt(at + 1) : done.current());
  const answer = (hit: boolean) => void report({ line: probe.ask.line, kind: probe.ask.kind, item: probe.item, hit });
  const shared = { lane, probe, onAnswer: answer, onNext: next };
  return (
    <div className="lv-probe" key={at}>
      {probe.ask.line === "tune" ? <TuneProbe {...shared} /> : probe.ask.line === "mouth" ? <SayProbe {...shared} /> : <ChooseProbe {...shared} readingMode={readingMode} />}
    </div>
  );
}

interface OneProps {
  lane: StarterLanguage;
  probe: Probe;
  onAnswer: (hit: boolean) => void;
  onNext: () => void;
}

/** Right the first time, with no replay, within four seconds of hearing it. */
function useHit(onAnswer: (hit: boolean) => void) {
  const from = useRef<number | null>(null);
  const replayed = useRef(false);
  return {
    ready: () => {
      from.current ??= performance.now();
    },
    replay: () => {
      replayed.current = true;
    },
    answer: (right: boolean) =>
      onAnswer(right && !replayed.current && performance.now() - (from.current ?? performance.now()) <= ANSWER_WITHIN_MS),
  };
}

function ChooseProbe({ lane, probe, readingMode, onAnswer, onNext }: OneProps & { readingMode: ReadingMode }) {
  const [text, reading] = probe.line!;
  const eyes = probe.ask.line === "eyes";
  const [picked, setPicked] = useState<string | null>(null);
  const hit = useHit(onAnswer);
  const play = () => speakPhrase(text, lane, 1);
  useEffect(() => {
    if (eyes) hit.ready();
    else void play().then(hit.ready);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <p className="tb-eyebrow">What does it mean?</p>
      {eyes ? (
        <strong className="lv-read" lang={langTag(lane)}>{text}</strong>
      ) : (
        <Button className="sf-icon-btn lv-play" aria-label="Play it again" onClick={() => { hit.replay(); void play(); }}>
          <Volume2 size={28} aria-hidden="true" />
        </Button>
      )}
      <ul className="tb-options">
        {probe.options.map((option) => {
          const [, , english] = option;
          const right = option === probe.line;
          const state = picked === null ? undefined : right ? "right" : picked === english ? "wrong" : "other";
          return (
            <li key={english} data-state={state}>
              <Button className="tb-option" disabled={picked !== null} onClick={() => { setPicked(english); hit.answer(right); }}>
                <strong>{english}</strong>
                {state === "right" && <span className="tb-mark" aria-label="Correct">✓</span>}
                {state === "wrong" && <span className="tb-mark" aria-label="Not this one">✕</span>}
              </Button>
            </li>
          );
        })}
      </ul>
      {picked !== null && (
        <p className="lv-answer">
          {readingMode !== "reading" && <span lang={langTag(lane)}>{text}</span>}
          {(readingMode !== "hanzi" || !eyes) && <small>{reading}</small>}
        </p>
      )}
      <Button className="sf-btn" disabled={picked === null} onClick={onNext}>Continue</Button>
    </>
  );
}

function TuneProbe({ lane, probe, onAnswer, onNext }: OneProps) {
  const pair = items[lane].tune[Number(probe.item.slice("tune:".length)) - 1];
  const words: readonly TuneWord[] = [pair.first, pair.second];
  const [target] = useState(() => words[Math.random() < 0.5 ? 0 : 1]);
  const [picked, setPicked] = useState<TuneWord | null>(null);
  const hit = useHit(onAnswer);
  const play = () => sayLine({ ...target.line, sounds: target.sounds }, lane, { rate: 1 });
  useEffect(() => {
    void play().then(hit.ready);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <>
      <p className="tb-eyebrow">Which one?</p>
      <Button className="sf-icon-btn lv-play" aria-label="Play it again" onClick={() => { hit.replay(); void play(); }}>
        <Volume2 size={28} aria-hidden="true" />
      </Button>
      <div className="lv-pair">
        {words.map((word) => (
          <Button
            key={word.picture}
            className="lv-card"
            aria-label={word.name}
            data-state={picked === null ? undefined : word === target ? "right" : word === picked ? "wrong" : "other"}
            disabled={picked !== null}
            onClick={() => { setPicked(word); hit.answer(word === target); }}
          >
            <Picture id={word.picture} />
          </Button>
        ))}
      </div>
      <Button className="sf-btn" disabled={picked === null} onClick={onNext}>Continue</Button>
    </>
  );
}

const faceNames: readonly [Face, string][] = [["said", "I said that"], ["some", "Some of it"], ["nothing", "Not yet"]];

function SayProbe({ lane, probe, onAnswer, onNext }: OneProps) {
  const [text, reading, english] = probe.line!;
  const [step, setStep] = useState<"listening" | "model" | "faces">("listening");
  const turn = useRef({ started: false, syllables: 0 });
  const next = useRef(onNext);
  next.current = onNext;

  useEffect(() => {
    const life = new AbortController();
    const { signal } = life;
    void (async () => {
      const listener = await openListener();
      try {
        const heard = await listener.hear({ startMs: ANSWER_WITHIN_MS, mostMs: 12_000, quietMs: 1_500, signal });
        turn.current = { started: heard.started, syllables: heard.started ? countSyllables(heard.pcm, heard.sampleRate) : 0 };
      } finally {
        listener.close();
      }
      setStep("model");
      await speakPhrase(text, lane, 1);
      if (!signal.aborted) setStep("faces");
    })().catch(() => {
      // A microphone that will not open says nothing about the learner.
      if (!signal.aborted) next.current();
    });
    return () => life.abort();
  }, [lane, text]);

  const needed = Math.ceil((text.match(/\p{Script=Han}/gu)?.length ?? 1) * SHARE_SAID);
  return (
    <>
      <p className="tb-eyebrow">How would you say it?</p>
      <strong>{english}</strong>
      {step === "listening" ? (
        <p className="lv-turn" role="status"><Mic size={22} aria-hidden="true" /> Your turn</p>
      ) : (
        <p className="lv-answer"><span lang={langTag(lane)}>{text}</span><small>{reading}</small></p>
      )}
      <div className="lv-faces">
        {faceNames.map(([face, name]) => (
          <Button
            key={face}
            className="tb-ghost"
            disabled={step !== "faces"}
            onClick={() => {
              onAnswer(sceneIsPassed({ ...turn.current, needed, face }));
              onNext();
            }}
          >
            {name}
          </Button>
        ))}
      </div>
    </>
  );
}
