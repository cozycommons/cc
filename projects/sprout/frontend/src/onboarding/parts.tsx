import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@ui-sdk/react/button";
import { Mic, RotateCcw, Volume2 } from "lucide-react";
import {
  ASK_AGAIN_MS,
  climb,
  EYES_ITEMS,
  inOrder,
  mostPairs,
  sceneIsPassed,
  shouldCopy,
  START_SPEAKING_MS,
  startMouth,
  type Climb,
  type Copied,
  type Cut,
  type Face,
} from "../../../src/levels/check.ts";
import type { Player } from "../../../src/contracts/levels.ts";
import type { StarterLanguage } from "../languages";
import type { SpokenLine } from "../spokenLines";
import { trackF0 } from "../pitch";
import { useIdle, usePartTime, type Clock } from "./clock";
import { copiedPair, countSyllables, voicedHz } from "./hear";
import { earQuestions, items, messageQuestions, scenes, signQuestions, type CheckLine, type Choice, type SpokenCheckLine, type TuneWord } from "./items";
import type { Listener } from "./listener";
import { useNarrator, type Voice } from "./narrator";
import { Picture, type PictureId } from "./pictures";

const TAPPED_MS = 320;

export interface PartProps {
  lane: StarterLanguage;
  clock: Clock;
  /** Set when the learner stops or the clock runs out. The part ends with what it has. */
  cut: Cut;
}

export function shuffled<Item>(list: readonly Item[]): Item[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The short line on screen. The voice has already said it, and a tap says it again. */
export function Ask({ children, onAgain }: { children: string; onAgain?: () => void }) {
  if (!onAgain) return <p className="lc-ask">{children}</p>;
  return <Button className="lc-ask" aria-label={`${children} Say it again`} onClick={onAgain}>{children}</Button>;
}

export function NotSure({ onClick, children = "Not sure" }: { onClick: () => void; children?: ReactNode }) {
  return <Button className="lc-unsure" onClick={onClick}>{children}</Button>;
}

interface CardProps {
  picture: PictureId;
  label: string;
  shown?: boolean;
  lit?: boolean;
  pulse?: boolean;
  picked?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export function PictureCard({ picture, label, shown = false, lit = false, pulse = false, picked = false, disabled = false, onClick }: CardProps) {
  return (
    <Button
      className="lc-card"
      aria-label={shown ? undefined : label}
      aria-pressed={picked}
      data-lit={lit || undefined}
      data-pulse={pulse || undefined}
      disabled={disabled}
      onClick={onClick}
    >
      <Picture id={picture} />
      {shown && <span>{label}</span>}
    </Button>
  );
}

/** Shows the tap for a moment, without saying whether it was right. */
function useTap<Pick>(onPick: (pick: Pick) => void) {
  const [picked, setPicked] = useState<Pick | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const tap = (pick: Pick) => {
    if (picked !== null) return;
    setPicked(() => pick);
    timer.current = setTimeout(() => {
      setPicked(null);
      onPick(pick);
    }, TAPPED_MS);
  };
  return { picked, tap };
}

interface QuestionProps {
  lane: StarterLanguage;
  ask: string;
  /** The right one comes first. */
  choices: readonly Choice[];
  spoken?: boolean;
  stage?: PictureId;
  clips?: readonly SpokenCheckLine[];
  above?: ReactNode;
  /** The child version may hear the clip once more. */
  mayReplay?: boolean;
  onAnswer: (right: boolean) => void;
}

function Question({ lane, ask, choices, spoken = false, stage, clips = [], above, mayReplay = false, onAnswer }: QuestionProps) {
  const [order] = useState(() => shuffled(choices));
  const [open, setOpen] = useState(false);
  const [settled, setSettled] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [lit, setLit] = useState<number | null>(null);
  const [asked, setAsked] = useState(1);
  const [replays, setReplays] = useState(mayReplay ? 1 : 0);
  const { tell, hush } = useNarrator(lane);
  const { picked, tap } = useTap<Choice>((choice) => onAnswer(choice === choices[0]));

  async function readChoices(voice: Voice) {
    for (const [at, choice] of order.entries()) {
      setLit(at);
      await voice.english(choice.label);
    }
    setLit(null);
  }
  async function playClips(voice: Voice) {
    setPlaying(true);
    for (const [at, clip] of clips.entries()) await voice.chinese(clip, at === 1);
    setPlaying(false);
  }

  useEffect(() => {
    tell(async (voice) => {
      await voice.english(ask);
      await voice.wait(250);
      if (!spoken) setOpen(true);
      await playClips(voice);
      setOpen(true);
      if (spoken) await readChoices(voice);
      setSettled(true);
    });
    // One question is one mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tell]);

  function askAgain() {
    setAsked((times) => times + 1);
    if (!settled) return;
    tell(async (voice) => {
      await voice.english(ask);
      if (spoken) await readChoices(voice);
    });
  }
  useIdle(settled && picked === null, ASK_AGAIN_MS, asked, askAgain);

  return (
    <>
      <Ask onAgain={settled ? askAgain : undefined}>{ask}</Ask>
      {stage && <div className="lc-stage" data-speaking={playing || undefined}><Picture id={stage} /></div>}
      {clips.length > 0 && !stage && <p className="lc-sound" data-on={playing || undefined}><Volume2 size={34} aria-hidden="true" /></p>}
      {above}
      <div className="lc-grid" data-waiting={!open || undefined}>
        {order.map((choice, at) => (
          <PictureCard
            key={choice.picture}
            {...choice}
            shown={spoken}
            lit={lit === at}
            pulse={asked > 1 && at === 0 && picked === null}
            picked={picked === choice}
            disabled={!open}
            onClick={() => {
              hush();
              setLit(null);
              setPlaying(false);
              tap(choice);
            }}
          />
        ))}
      </div>
      <div className="lc-foot">
        {replays > 0 && (
          <Button
            className="lc-quiet"
            disabled={!settled}
            onClick={() => {
              setReplays(0);
              setAsked((times) => times + 1);
              tell(playClips);
            }}
          >
            <RotateCcw size={18} aria-hidden="true" /> Hear it once more
          </Button>
        )}
        <NotSure
          onClick={() => {
            hush();
            onAnswer(false);
          }}
        />
      </div>
    </>
  );
}

/** Ends the part once, when it is cut from outside. */
function useCut(cut: Cut, onCut: (cut: Cut) => void) {
  const call = useRef(onCut);
  call.current = onCut;
  useEffect(() => {
    if (cut) call.current(cut);
  }, [cut]);
}

export function EarPart({ lane, clock, cut, start, child, onEnd }: PartProps & {
  start: Climb;
  child: boolean;
  onEnd: (state: Climb, cut: Cut) => void;
}) {
  const [state, setState] = useState(start);
  const isOver = usePartTime("ear", clock);
  useCut(cut, (reason) => onEnd(state, reason));
  const question = earQuestions[state.at - 1];
  return (
    <Question
      key={state.at}
      lane={lane}
      {...question}
      clips={items[lane].ear[state.at - 1]}
      mayReplay={child}
      onAnswer={(right) => {
        const next = climb(state, right);
        if (next.done) onEnd(next, null);
        else if (isOver()) onEnd(next, "timed_out");
        else setState(next);
      }}
    />
  );
}

export const faces: readonly { face: Face; picture: PictureId; label: string; grownUp: string }[] = [
  { face: "said", picture: "said-it", label: "I said that, or something as good", grownUp: "They said thank you" },
  { face: "some", picture: "said-some", label: "I said some of it", grownUp: "They said a bit of it" },
  { face: "nothing", picture: "said-nothing", label: "I said nothing, or English", grownUp: "Nothing, or English" },
];

const MOST_SPEAKING_MS = 15_000;
const THINKING_MS = 1_800;

export interface MouthOutcome {
  state: Climb;
  silentAtFirst: boolean;
  cut: Cut;
  hz: number[];
}

type SceneStep = "scene" | "listening" | "model" | "faces";

export function MouthPart({ lane, clock, cut, ear, listener, hasVoice, onEnd }: PartProps & {
  ear: number;
  listener: Listener;
  hasVoice: boolean;
  onEnd: (outcome: MouthOutcome) => void;
}) {
  const [state, setState] = useState(() => startMouth("adult", ear));
  const [step, setStep] = useState<SceneStep>("scene");
  const heard = useRef({ started: false, syllables: 0, silentAtFirst: false, hz: [] as number[] });
  const isOver = usePartTime("mouth", clock);
  const { tell, hush } = useNarrator(lane);
  const scene = scenes[state.at - 1];
  const model = items[lane].mouth[state.at - 1];

  const end = (next: Climb, reason: Cut) => {
    hush();
    onEnd({ state: next, silentAtFirst: heard.current.silentAtFirst, cut: reason, hz: heard.current.hz });
  };
  useCut(cut, (reason) => end(state, reason));

  function answer(face: Face) {
    const { started, syllables } = heard.current;
    const next = climb(state, sceneIsPassed({ started, syllables, needed: scene.syllables, face }));
    if (next.done) end(next, null);
    else if (isOver()) end(next, "timed_out");
    else {
      setState(next);
      setStep("scene");
    }
  }

  async function playModel(voice: Voice) {
    setStep("model");
    await voice.chinese(model);
    await voice.wait(hasVoice ? 300 : 1_600);
  }

  useEffect(() => {
    tell(async (voice) => {
      await voice.english(scene.say);
      setStep("listening");
      const turn = await listener
        .hear({ startMs: START_SPEAKING_MS, mostMs: MOST_SPEAKING_MS, quietMs: THINKING_MS, signal: voice.signal })
        .catch((error: unknown) => {
          if (voice.signal.aborted) throw error;
          return null;
        });
      if (!turn) return end(state, "no_microphone");
      const track = trackF0(turn.pcm, turn.sampleRate);
      const { started } = turn;
      heard.current.started = started;
      heard.current.syllables = started ? countSyllables(turn.pcm, turn.sampleRate, track) : 0;
      if (started) heard.current.hz.push(...voicedHz(track));
      if (state.asked === 0) heard.current.silentAtFirst = !started;
      await playModel(voice);
      if (!started) return answer("nothing");
      setStep("faces");
      await voice.english("What did you say?");
    });
    // One scene is one run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, tell, listener]);
  useIdle(step === "faces", ASK_AGAIN_MS, state, () => tell((voice) => voice.english("What did you say?")));

  function giveUp() {
    heard.current.started = false;
    heard.current.syllables = 0;
    if (state.asked === 0) heard.current.silentAtFirst = true;
    tell(async (voice) => {
      await playModel(voice);
      answer("nothing");
    });
  }

  if (step === "faces") {
    return (
      <>
        <Ask>What did you say?</Ask>
        <ModelLine line={model} shown={!hasVoice} />
        <Faces onPick={answer} />
      </>
    );
  }
  return (
    <>
      <Ask>{scene.short}</Ask>
      <div className="lc-stage" data-big><Picture id={scene.picture} /></div>
      <p className="lc-turn" data-on={step === "listening" || undefined} role="status">
        {step === "listening" ? <><Mic size={26} aria-hidden="true" /> Your turn</> : step === "model" ? "One good answer" : " "}
      </p>
      <ModelLine line={model} shown={step === "model" && !hasVoice} />
      <div className="lc-foot">{step === "model" ? <span className="lc-hold" /> : <NotSure onClick={giveUp} />}</div>
    </>
  );
}

/** Only for a device that cannot say it. */
function ModelLine({ line, shown }: { line: CheckLine; shown: boolean }) {
  if (!shown) return null;
  return <p className="lc-model"><span lang="zh-Hant">{line.text}</span><small>{line.reading}</small></p>;
}

function Faces({ grownUp = false, onPick }: { grownUp?: boolean; onPick: (face: Face) => void }) {
  const { picked, tap } = useTap<Face>(onPick);
  return (
    <div className="lc-faces">
      {faces.map(({ face, picture, label, grownUp: told }) => (
        <PictureCard key={face} picture={picture} label={grownUp ? told : label} shown picked={picked === face} onClick={() => tap(face)} />
      ))}
    </div>
  );
}

/** One scene, played for real. The grown-up is the only witness, so nothing here is measured. */
export function ChildMouthPart({ lane, cut, hasVoice, onEnd }: Omit<PartProps, "clock"> & { hasVoice: boolean; onEnd: (state: Climb, cut: Cut) => void }) {
  const [given, setGiven] = useState(false);
  const [state] = useState(() => startMouth("child", 0));
  const { tell } = useNarrator(lane);
  useCut(cut, (reason) => onEnd(state, reason));
  const give = "Grown-up, hand your child something nice.";
  const ask = "What did they say?";
  const [thanks] = items[lane].mouth;
  useEffect(() => {
    tell((voice) => voice.english(given ? ask : give));
  }, [given, tell]);
  useIdle(true, ASK_AGAIN_MS, given, () => tell((voice) => voice.english(given ? ask : give)));

  if (!given) {
    return (
      <>
        <Ask>{give}</Ask>
        <div className="lc-stage" data-big><Picture id="give-nice" /></div>
        <div className="lc-foot"><Button className="sf-btn" onClick={() => setGiven(true)}>They have it</Button></div>
      </>
    );
  }
  return (
    <>
      <Ask>{ask}</Ask>
      <Faces grownUp onPick={(face) => onEnd(climb(state, face === "said"), null)} />
      <div className="lc-foot">
        {hasVoice ? (
          <Button className="lc-quiet" onClick={() => tell((voice) => voice.chinese(thanks))}>Hear what they could say</Button>
        ) : <ModelLine line={thanks} shown />}
      </div>
    </>
  );
}

type TuneStep = { kind: "teach" } | { kind: "ask"; time: 1 | 2; target: 0 | 1 } | { kind: "copy"; listening: boolean };
const either = (): 0 | 1 => (Math.random() < 0.5 ? 0 : 1);
const heardAs = ({ line, sounds }: TuneWord): SpokenLine => ({ ...line, sounds });

export function TunePart({ lane, clock, cut, player, listener, onEnd }: PartProps & {
  player: Player;
  listener: Listener | null;
  onEnd: (state: Climb, copied: Copied, cut: Cut, hz: number[]) => void;
}) {
  const [state, setState] = useState(() => inOrder(mostPairs(player)));
  const [step, setStep] = useState<TuneStep>({ kind: "teach" });
  const [lit, setLit] = useState<0 | 1 | null>(null);
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(1);
  const [playing, setPlaying] = useState(false);
  const firstRight = useRef(false);
  const isOver = usePartTime("tune", clock);
  const { tell, hush } = useNarrator(lane);
  const pair = items[lane].tune[step.kind === "copy" ? 0 : state.at - 1];
  const words = [pair.first, pair.second] as const;
  const { picked, tap } = useTap<0 | 1>(choose);
  useCut(cut, (reason) => onEnd(state, "unasked", reason, []));

  function askFor(time: 1 | 2) {
    const target = either();
    setStep({ kind: "ask", time, target });
    setOpen(false);
    setAsked(1);
    tell(async (voice) => {
      await voice.english(time === 1 ? "Now, which one?" : "And this one?");
      setOpen(true);
      setPlaying(true);
      await voice.chinese(heardAs(words[target]), time === 2);
      setPlaying(false);
    });
  }

  useEffect(() => {
    if (step.kind !== "teach") return;
    tell(async (voice) => {
      if (state.asked === 0) await voice.english("Listen to the tune.");
      for (const at of [0, 1] as const) {
        setLit(at);
        await voice.english(`This is ${words[at].name}.`);
        await voice.chinese(heardAs(words[at]));
        await voice.wait(200);
        await voice.chinese(heardAs(words[at]));
        await voice.wait(200);
      }
      setLit(null);
      askFor(1);
    });
    // One pair is one lesson.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, step.kind, tell]);

  function judge(right: boolean) {
    const next = climb(state, right);
    const late = !next.done && isOver();
    if (!next.done && !late) {
      setState(next);
      setStep({ kind: "teach" });
      return;
    }
    if (!late && listener && shouldCopy(player, next.best)) {
      setState(next);
      copy(listener, next);
      return;
    }
    hush();
    onEnd(next, "unasked", late ? "timed_out" : null, []);
  }

  function choose(pick: 0 | 1) {
    if (step.kind !== "ask") return;
    setPlaying(false);
    const right = pick === step.target;
    if (step.time === 1) {
      firstRight.current = right;
      askFor(2);
    } else judge(right && firstRight.current);
  }

  function copy(ears: Listener, done: Climb) {
    setStep({ kind: "copy", listening: false });
    const [first, second] = [items[lane].tune[0].first, items[lane].tune[0].second];
    tell(async (voice) => {
      await voice.english("Copy me. First the one, then the other.");
      setLit(0);
      await voice.chinese(heardAs(first));
      setLit(1);
      await voice.chinese(heardAs(second));
      setLit(null);
      setStep({ kind: "copy", listening: true });
      const turn = await ears
        .hear({ startMs: START_SPEAKING_MS, mostMs: 6_000, quietMs: THINKING_MS, signal: voice.signal })
        .catch((error: unknown) => {
          if (voice.signal.aborted) throw error;
          return null;
        });
      if (!turn?.started) return onEnd(done, "unasked", null, []);
      const track = trackF0(turn.pcm, turn.sampleRate);
      onEnd(done, copiedPair(turn.pcm, turn.sampleRate, lane, track), null, voicedHz(track));
    });
  }

  const again = () => {
    setAsked((times) => times + 1);
    tell((voice) => voice.english("Which one did you hear?"));
  };
  useIdle(open && step.kind === "ask" && picked === null, ASK_AGAIN_MS, asked, again);

  const caption = step.kind === "teach" ? "Listen to the tune" : step.kind === "copy" ? "Copy me. First one, then the other" : step.time === 1 ? "Which one?" : "And this one?";
  return (
    <>
      <Ask>{caption}</Ask>
      {step.kind !== "copy" && <p className="lc-sound" data-on={playing || lit !== null || undefined}><Volume2 size={34} aria-hidden="true" /></p>}
      <div className="lc-grid" data-pair data-waiting={(step.kind === "ask" && !open) || undefined}>
        {words.map((word, at) => (
          <PictureCard
            key={word.picture}
            picture={word.picture}
            label={word.name}
            lit={lit === at}
            pulse={asked > 1 && at === 0 && step.kind === "ask" && picked === null}
            picked={picked === at}
            disabled={step.kind !== "ask" || !open}
            onClick={() => tap(at === 0 ? 0 : 1)}
          />
        ))}
      </div>
      {step.kind === "copy" && (
        <p className="lc-turn" data-on={step.listening || undefined} role="status">
          {step.listening ? <><Mic size={26} aria-hidden="true" /> Your turn</> : " "}
        </p>
      )}
      <div className="lc-foot">
        {step.kind === "copy" ? (
          <NotSure onClick={() => { hush(); onEnd(state, "unasked", null, []); }}>Skip this</NotSure>
        ) : (
          <NotSure onClick={() => { setLit(null); setPlaying(false); judge(false); }} />
        )}
      </div>
    </>
  );
}

function Signs({ lane, at, onAnswer }: { lane: StarterLanguage; at: number; onAnswer: (right: boolean) => void }) {
  const { ask, look } = signQuestions[at];
  const signs = items[lane].signs[at];
  const [order] = useState(() => shuffled(signs));
  const [asked, setAsked] = useState(1);
  const { tell, hush } = useNarrator(lane);
  const { picked, tap } = useTap<CheckLine>((sign) => onAnswer(sign === signs[0]));
  useEffect(() => {
    tell((voice) => voice.english(ask));
  }, [ask, tell]);
  const again = () => {
    setAsked((times) => times + 1);
    tell((voice) => voice.english(ask));
  };
  useIdle(picked === null, ASK_AGAIN_MS, asked, again);
  return (
    <>
      <Ask onAgain={again}>{ask}</Ask>
      <div className="lc-signs" data-look={look}>
        {order.map((sign, place) => (
          <Button
            key={sign.text}
            className="lc-sign"
            lang="zh-Hant"
            aria-pressed={picked === sign}
            data-pulse={(asked > 1 && place === 0 && picked === null) || undefined}
            onClick={() => { hush(); tap(sign); }}
          >
            <span>{sign.text}</span>
          </Button>
        ))}
      </div>
      <div className="lc-foot"><NotSure onClick={() => { hush(); onAnswer(false); }} /></div>
    </>
  );
}

export function EyesPart({ lane, clock, cut, onEnd }: PartProps & { onEnd: (state: Climb | "skipped", cut: Cut) => void }) {
  const [reads, setReads] = useState(false);
  const [state, setState] = useState(() => inOrder(EYES_ITEMS));
  const isOver = usePartTime("eyes", clock);
  const { tell } = useNarrator(lane);
  useCut(cut, (reason) => onEnd(state, reason));
  const ask = "Can you read any Chinese?";
  useEffect(() => {
    if (!reads) tell((voice) => voice.english(ask));
  }, [reads, tell]);

  if (!reads) {
    return (
      <>
        <Ask>{ask}</Ask>
        <div className="lc-stage" data-big><Picture id="book" /></div>
        <div className="lc-foot">
          <Button className="sf-btn" onClick={() => onEnd("skipped", null)}>Skip this. I don't read Chinese</Button>
          <NotSure onClick={() => setReads(true)}>Yes, a bit</NotSure>
        </div>
      </>
    );
  }
  const answer = (right: boolean) => {
    const next = climb(state, right);
    if (next.done) onEnd(next, null);
    else if (isOver()) onEnd(next, "timed_out");
    else setState(next);
  };
  if (state.at <= signQuestions.length) return <Signs key={state.at} lane={lane} at={state.at - 1} onAnswer={answer} />;
  const message = state.at - signQuestions.length - 1;
  return (
    <Question
      key={state.at}
      lane={lane}
      {...messageQuestions[message]}
      above={<p className="lc-message" lang="zh-Hant">{items[lane].messages[message].text}</p>}
      onAnswer={answer}
    />
  );
}
