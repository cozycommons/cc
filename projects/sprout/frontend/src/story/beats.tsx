import { useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { langTag } from "../languages";
import { nativeBridge } from "../nativeBridge";
import { Picture } from "./art/Picture";
import { judge, rises, whichOf } from "./hear";
import { syllablesOf } from "./lines";
import { Choices, LineCard, Next, Outcome, Scene, Speak, usePlay, useOpening, type Said } from "./parts";
import type {
  Beat,
  Choice,
  CollectBeat,
  Dish,
  GuessBeat,
  HideBeat,
  OrderBeat,
  ReplyBeat,
  ReplyChoice,
  SayBeat,
  ShowBeat,
  Shown,
  TuneBeat,
} from "./types";

interface BeatProps<B extends Beat> {
  beat: B;
  onNext: () => void;
}

function Show({ beat, onNext }: BeatProps<ShowBeat>) {
  const { lane, voice } = usePlay();
  const lines = beat.lines ?? [];
  useOpening(beat.id, lines, beat.fast);
  return (
    <>
      <Scene id={beat.picture} />
      <div className="st-talk">
        {lines.length > 2 ? (
          <ul className="st-pile" lang={langTag(lane)}>
            {lines.map((line) => (
              <li key={line.text} data-speaking={voice.speaking === line.text || undefined}>{line.text}</li>
            ))}
          </ul>
        ) : (
          lines.map((line) => <LineCard key={line.text} line={line} meaning={beat.meaning} small={lines.length > 1} />)
        )}
        {beat.note && <p className="st-note">{beat.note}</p>}
      </div>
      <div className="st-actions">
        {lines.length > 2 && <Button className="st-text" onClick={() => void voice.say(lines, beat.fast)}>Again</Button>}
        <Next onNext={onNext} />
      </div>
    </>
  );
}

function Guess({ beat, onNext }: BeatProps<GuessBeat>) {
  const [wrong, setWrong] = useState<ReadonlySet<string>>(new Set());
  const [picked, setPicked] = useState<Choice | null>(null);
  const [aside, setAside] = useState<Shown | null>(null);
  useOpening(beat.id, beat.line ? [beat.line] : []);
  const right = beat.choices.find((choice) => choice.right);
  const shown = picked ? (beat.then ?? picked.then ?? null) : aside;

  function pick(choice: Choice) {
    if (choice.right || beat.vote) {
      nativeBridge.haptic("success");
      setAside(null);
      setPicked(choice);
      return;
    }
    nativeBridge.haptic("warning");
    setWrong(new Set(wrong).add(choice.id));
    setAside(choice.then ?? null);
  }

  return (
    <>
      <Scene id={shown?.picture ?? beat.picture} />
      <div className="st-talk">
        {picked ? (
          <Outcome shown={{ picture: beat.picture, ...shown, line: shown?.line ?? beat.line }} />
        ) : (
          beat.line && <LineCard line={beat.line} />
        )}
        {!picked && aside?.note && <p className="st-note">{aside.note}</p>}
        {!picked && <h3 className="st-ask">{beat.ask}</h3>}
      </div>
      <div className="st-actions">
        <Choices
          choices={beat.choices}
          wrong={wrong}
          picked={picked ? (beat.vote ? (right?.id ?? picked.id) : picked.id) : null}
          onPick={pick}
        />
        {picked && <Next onNext={onNext} />}
      </div>
    </>
  );
}

function Tune({ beat, onNext }: BeatProps<TuneBeat>) {
  useOpening(beat.id, beat.tunes.map((tune) => tune.line));
  return (
    <>
      <Scene id={beat.picture} />
      <div className="st-talk">
        <h3 className="st-ask">{beat.ask}</h3>
        <ul className="st-tunes">
          {beat.tunes.map((tune) => (
            <li key={tune.line.text} className="st-tune">
              <Picture id={tune.picture} />
              <div>
                <LineCard line={tune.line} marks={tune.marks} said={tune.said} meaning small />
                <p className="st-move">{tune.move}</p>
              </div>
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

/** How loud a shout has to be, as a level from 0 to 1. Each miss asks for a little less. */
const LOUD = 0.38;
const EASIER = 0.75;

type Told = { shown: Shown; kind: "then" | "quiet" | "rising"; off?: number[] };

function useTake() {
  const { lane, prefs, ear } = usePlay();
  const life = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    life.current = controller;
    return () => controller.abort();
  }, []);
  return (pcm: Float32Array) => ({ lane, pcm, prefs, online: ear.online === true, signal: life.current.signal });
}

function Say({ beat, onNext }: BeatProps<SayBeat>) {
  const [told, setTold] = useState<Told | null>(null);
  const [checking, setChecking] = useState(false);
  const [misses, setMisses] = useState(0);
  const take = useTake();
  useOpening(beat.id, beat.cue ? [beat.cue, beat.line] : [beat.line]);
  const quiet: Told = {
    kind: "quiet",
    shown: beat.quiet ?? { picture: beat.picture, note: beat.loud ? "Too quiet." : "Nothing heard." },
  };

  function miss() {
    nativeBridge.haptic("warning");
    setMisses((count) => count + 1);
    setTold(quiet);
  }

  async function said(result: Said) {
    if (result.kind === "skipped") return onNext();
    if (result.kind === "told") return setTold({ kind: "then", shown: beat.then });
    if (result.kind === "silent") return miss();
    if (beat.loud && result.peak < LOUD * EASIER ** misses) return miss();
    setChecking(true);
    const outcome = await judge(beat.line, take(result.pcm)).catch(() => null);
    setChecking(false);
    if (!outcome) return miss();
    if (beat.rising && rises(result.pcm)) return setTold({ kind: "rising", shown: beat.rising });
    nativeBridge.haptic("success");
    const off = outcome.result.syllables.flatMap(({ index, verdict }) => (verdict === "amber" || verdict === "red" ? [index] : []));
    setTold({ kind: "then", shown: beat.then, off });
  }

  return (
    <>
      <Scene id={told?.shown.picture ?? beat.picture} />
      <div className="st-talk">
        {told ? (
          <>
            <Outcome shown={told.shown} />
            {told.kind === "then" && told.off && told.off.length > 0 && (
              <div className="st-heard">
                <p className="st-note">Listen to the marked part again.</p>
                <LineCard line={beat.line} off={told.off} small />
              </div>
            )}
          </>
        ) : (
          <>
            {beat.cue && <LineCard line={beat.cue} meaning small />}
            {beat.ask && <h3 className="st-ask">{beat.ask}</h3>}
            <LineCard line={beat.line} meaning />
          </>
        )}
      </div>
      <div className="st-actions">
        {checking ? (
          <p className="st-note" role="status">Listening back</p>
        ) : told?.kind === "then" ? (
          <Next onNext={onNext} />
        ) : told ? (
          <>
            <Button className="sf-btn st-next" onClick={() => setTold(null)}>Again</Button>
            <Next onNext={onNext} label="Go on" quiet />
          </>
        ) : (
          <Speak label={beat.loud ? "Shout it" : "Say it"} waitMs={beat.waitMs} onSaid={(result) => void said(result)} />
        )}
      </div>
    </>
  );
}

function Reply({ beat, onNext }: BeatProps<ReplyBeat>) {
  const { lane, keep } = usePlay();
  const [choice, setChoice] = useState<ReplyChoice | null>(null);
  const [done, setDone] = useState(false);
  const [missed, setMissed] = useState(false);
  useOpening(beat.id, [beat.cue]);

  function said(result: Said) {
    if (!choice) return;
    if (result.kind === "skipped") return onNext();
    if (result.kind === "silent") return setMissed(true);
    nativeBridge.haptic("success");
    if (choice.keeps) keep(choice.keeps);
    setDone(true);
  }

  if (choice && done) {
    return (
      <>
        <Scene id={choice.then.picture} />
        <div className="st-talk">
          <Outcome shown={choice.then} />
          {!choice.then.note && <p className="st-note">{choice.name}</p>}
        </div>
        <div className="st-actions">
          {choice.again ? (
            <Button
              className="sf-btn st-next"
              onClick={() => {
                setChoice(null);
                setDone(false);
              }}
            >
              Pick again
            </Button>
          ) : (
            <Next onNext={onNext} />
          )}
        </div>
      </>
    );
  }

  return (
    <>
      <Scene id={beat.picture} />
      <div className="st-talk">
        <LineCard line={beat.cue} small={choice !== null} />
        {choice ? (
          <>
            <LineCard line={choice.line} meaning />
            {missed && <p className="st-note">Nothing heard.</p>}
          </>
        ) : (
          <h3 className="st-ask">{beat.ask ?? "What do you want to leave with?"}</h3>
        )}
      </div>
      <div className="st-actions">
        {choice ? (
          <Speak onSaid={said} />
        ) : (
          <div className="st-choices" data-count={beat.choices.length}>
            {beat.choices.map((option) => (
              <Button
                key={option.id}
                className="st-choice"
                aria-label={option.picture ? `${option.name}: ${option.line.text}` : option.line.text}
                onClick={() => setChoice(option)}
              >
                {option.picture && <Picture id={option.picture} />}
                <span className="st-word">
                  <span className="st-han" lang={langTag(lane)}>{option.line.text}</span>
                  <span className="st-reading">{option.line.reading}</span>
                </span>
              </Button>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

function DishTiles({ dishes, label, onPick }: { dishes: readonly Dish[]; label: string; onPick: (dish: Dish) => void }) {
  return (
    <div className="st-said">
      <p className="st-note">{label}</p>
      <div className="st-choices" data-count={dishes.length}>
        {dishes.map((dish) => (
          <Button key={dish.id} className="st-choice" aria-label={dish.name} onClick={() => onPick(dish)}>
            <Picture id={dish.picture} />
          </Button>
        ))}
      </div>
    </div>
  );
}

interface OrderingProps {
  want: Dish;
  pair: readonly [Dish, Dish];
  help: boolean;
  ask: string;
  picture: Beat["picture"];
  /** Called with what was brought. Null when the learner moved on without ordering. */
  onBrought: (dish: Dish | null) => void;
  /** Shown beside the consequence, for the round where every dish is wanted. */
  onwards?: (dish: Dish) => { label: string; again: boolean };
}

/** One order at the waiter's table. He brings what the tune said, which may not be what was meant. */
function Ordering({ want, pair, help, ask, picture, onBrought, onwards }: OrderingProps) {
  const { lane, keep, voice } = usePlay();
  const [brought, setBrought] = useState<Dish | null>(null);
  const [lost, setLost] = useState<"unclear" | "silent" | null>(null);
  const [checking, setChecking] = useState(false);
  const take = useTake();
  const readings = pair.map((dish) => syllablesOf(lane, dish.line) ?? []);
  const marks = help ? readings[0].flatMap((syllable, index) => (syllable.reading === readings[1][index]?.reading ? [] : [index])) : undefined;

  function bring(dish: Dish) {
    nativeBridge.haptic(dish.id === want.id ? "success" : "medium");
    keep(dish.id);
    setLost(null);
    setBrought(dish);
    if (dish.then.line) void voice.say([dish.then.line]);
  }

  async function said(result: Said) {
    if (result.kind === "skipped") return onBrought(null);
    if (result.kind === "told") return;
    if (result.kind === "silent") return setLost("silent");
    setChecking(true);
    const which = await whichOf([pair[0].line, pair[1].line], take(result.pcm)).catch(() => "unclear" as const);
    setChecking(false);
    if (which === "unclear" || which === "silent") return setLost(which);
    bring(pair[which]);
  }

  if (brought) {
    const after = onwards?.(brought) ?? { label: "Next", again: brought.id !== want.id };
    return (
      <>
        <Scene id={brought.then.picture} />
        <div className="st-talk">
          <Outcome shown={brought.then} />
          <p className="st-note">{brought.name}</p>
        </div>
        <div className="st-actions">
          {after.again && <Button className="sf-btn st-next" onClick={() => setBrought(null)}>Again</Button>}
          <Next onNext={() => onBrought(brought)} label={after.again ? "Go on" : after.label} quiet={after.again} />
        </div>
      </>
    );
  }

  return (
    <>
      <Scene id={lost === "unclear" ? "w-what" : picture} />
      <div className="st-talk">
        <h3 className="st-ask">{ask}</h3>
        <LineCard line={want.line} meaning marks={marks} said={want.said} />
        {help && <p className="st-move">{pair[0].name} or {pair[1].name.toLowerCase()}. Only the tune differs.</p>}
        {lost && <p className="st-note">{lost === "unclear" ? "He did not catch that." : "Nothing heard."}</p>}
      </div>
      <div className="st-actions">
        {checking ? (
          <p className="st-note" role="status">He is listening</p>
        ) : (
          <Speak onSaid={(result) => void said(result)} label={lost ? "Say it again" : "Say it"}>
            <DishTiles dishes={pair} label="Then tap what you said." onPick={bring} />
          </Speak>
        )}
        {lost === "unclear" && !checking && <DishTiles dishes={pair} label="Or tap what you said." onPick={bring} />}
      </div>
    </>
  );
}

function Order({ beat, onNext }: BeatProps<OrderBeat>) {
  const want = beat.dishes.find((dish) => dish.id === beat.want) ?? beat.dishes[0];
  useOpening(beat.id, beat.help ? [want.line] : []);
  return <Ordering want={want} pair={beat.dishes} help={beat.help ?? false} ask={beat.ask} picture={beat.picture} onBrought={onNext} />;
}

function Collect({ beat, onNext }: BeatProps<CollectBeat>) {
  const { kept } = usePlay();
  const dishes = beat.pairs.flat();
  const [wanted, setWanted] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const missing = dishes.filter((dish) => !kept.has(dish.id));
  const want = dishes.find((dish) => dish.id === wanted) ?? null;
  const pair = want && beat.pairs.find((dishes) => dishes.includes(want));

  if (want && pair) {
    return (
      <Ordering
        key={`${want.id} ${round}`}
        want={want}
        pair={pair}
        help
        ask={`Get ${want.name.toLowerCase()}.`}
        picture={beat.picture}
        onBrought={() => {
          setWanted(null);
          setRound((count) => count + 1);
        }}
        onwards={() => ({ label: "To the shelf", again: false })}
      />
    );
  }

  return (
    <>
      <Scene id={beat.picture} />
      <div className="st-talk">
        <h3 className="st-ask">{missing.length === 0 ? "You got them all." : beat.ask}</h3>
        <ul className="st-shelf" data-kind="collect">
          {dishes.map((dish) => (
            <li key={dish.id}>
              <Button
                className="st-slot"
                data-kept={kept.has(dish.id) || undefined}
                aria-label={kept.has(dish.id) ? `${dish.name}, on the shelf` : `Get ${dish.name}`}
                onClick={() => setWanted(dish.id)}
              >
                <Picture id={dish.picture} />
                <span>{dish.name}</span>
              </Button>
            </li>
          ))}
        </ul>
        {missing.length > 0 && <p className="st-move">Tap one to order it.</p>}
      </div>
      <div className="st-actions">
        <Next onNext={onNext} label={missing.length === 0 ? "Next" : "Enough"} quiet={missing.length > 0} />
      </div>
    </>
  );
}

const SETTLE_MS = 6_000;
const SHOUT_WAIT_MS = 15_000;
const NO_MIC_EVERY_MS = 9_000;
const MOST_CALLS = 12;

/** Real hide and seek. A grown-up hides the phone, the seeker shouts, and the phone gives itself away. */
function Hide({ beat, onNext }: BeatProps<HideBeat>) {
  const { voice, ear } = usePlay();
  const [place, setPlace] = useState<HideBeat["places"][number] | null>(null);
  const [found, setFound] = useState(false);
  const round = useRef(0);

  async function hide(spot: HideBeat["places"][number]) {
    const mine = ++round.current;
    const playing = () => round.current === mine;
    setFound(false);
    setPlace(spot);
    const startedAt = Date.now();
    for (let calls = 0; calls < MOST_CALLS && playing(); ) {
      const heard = await ear.listen(SHOUT_WAIT_MS);
      if (!playing()) return;
      if (heard.kind === "stopped") return;
      if (heard.kind === "blocked") await new Promise((resolve) => setTimeout(resolve, NO_MIC_EVERY_MS));
      else if (Date.now() - startedAt < SETTLE_MS) continue;
      if (!playing()) return;
      calls += 1;
      await voice.say([beat.here, spot.clue]);
    }
  }

  function stop() {
    round.current += 1;
    ear.stop();
    voice.stop();
  }
  useEffect(() => stop, []);

  if (!place) {
    return (
      <>
        <Scene id={beat.picture} />
        <div className="st-talk">
          <h3 className="st-ask">Grown-up: where will you hide the phone?</h3>
          <p className="st-note">Seeker, eyes shut. Then shout.</p>
          <LineCard line={beat.shout} meaning small />
        </div>
        <div className="st-actions">
          <Choices choices={beat.places.map(({ id, picture, name }) => ({ id, picture, name }))} onPick={({ id }) => {
            const spot = beat.places.find((entry) => entry.id === id);
            if (spot) void hide(spot);
          }} />
          <Next onNext={onNext} label="Not now" quiet />
        </div>
      </>
    );
  }

  if (found) {
    return (
      <>
        <Scene id="p-again" />
        <div className="st-talk">
          <LineCard line={beat.found} meaning />
          <LineCard line={beat.again} meaning small />
        </div>
        <div className="st-actions">
          <Button className="sf-btn st-next" onClick={() => setPlace(null)}>Hide again</Button>
          <Next onNext={onNext} label="Go on" quiet />
        </div>
      </>
    );
  }

  return (
    <>
      <Scene id="p-listen" />
      <div className="st-talk">
        <LineCard line={beat.shout} small />
        <p className="st-note">{ear.blocked ? "The phone calls out by itself." : "Shout. The phone answers."}</p>
      </div>
      <div className="st-actions">
        <Button
          className="sf-btn st-found"
          onClick={() => {
            stop();
            setFound(true);
            void voice.say([beat.found, beat.again]);
          }}
        >
          Found it!
        </Button>
      </div>
    </>
  );
}

export function BeatView({ beat, onNext }: BeatProps<Beat>) {
  switch (beat.kind) {
    case "show":
      return <Show beat={beat} onNext={onNext} />;
    case "guess":
      return <Guess beat={beat} onNext={onNext} />;
    case "tune":
      return <Tune beat={beat} onNext={onNext} />;
    case "say":
      return <Say beat={beat} onNext={onNext} />;
    case "reply":
      return <Reply beat={beat} onNext={onNext} />;
    case "order":
      return <Order beat={beat} onNext={onNext} />;
    case "collect":
      return <Collect beat={beat} onNext={onNext} />;
    case "hide":
      return <Hide beat={beat} onNext={onNext} />;
  }
}
