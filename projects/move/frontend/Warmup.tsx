import { useEffect, useState } from "react";
import { sound, unlockSound } from "../../commons/web/src/sprint/sound.js";
import { type Distance, clock } from "../src/sprints.ts";
import { type Body, FOCUSES, type Focus, type Minutes, type Step, planWarmup, total } from "../src/warmup.ts";
import { useAwake } from "./useSession.ts";
import { Tiles } from "./Tiles.tsx";

const KEY = "cozy-move:habits";
type Habits = Pick<Body, "feet" | "used" | "over40">;
// Only habits are remembered. How the runner feels is asked fresh every time.
const habits = (): Partial<Habits> => { try { return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Habits>; } catch { return {}; } };

export type View = "ask" | "plan" | "moves" | "check" | "over";

export function Warmup({ distance, last, flared, view, setView, onSprint, onLeave, setKind }: {
  distance: Distance; last?: Body["last"]; flared: boolean; view: View; setView: (view: View) => void;
  onSprint: (warm: boolean, cue: string) => void; onLeave: () => void; setKind: (kind?: Step["kind"]) => void;
}) {
  const [body, setBody] = useState<Partial<Body>>(() => ({ bone: false, cold: false, over40: false, last, ...habits() }));
  const [focus, setFocus] = useState<Focus>("switch");
  const [minutes, setMinutes] = useState<Minutes>(12);
  const [override, setOverride] = useState(false);
  const [at, setAt] = useState(0);
  const [hurt, setHurt] = useState(false);
  useAwake(view === "moves");
  useEffect(() => { window.scrollTo(0, 0); }, [view]);
  const go = (warm: boolean) => onSprint(warm, FOCUSES[focus].cue);
  const change = (next: Partial<Body>) => setBody((old) => ({ ...old, ...next }));
  const ready = body.calf && body.morning && body.feet && body.last && (body.feet === "cushioned" || body.used !== undefined);
  const plan = ready ? planWarmup({ used: true, ...body, flared } as Body, distance, minutes, override) : undefined;
  const step = view === "moves" ? plan?.steps[at] : undefined;
  useEffect(() => { setKind(step?.kind); return () => setKind(undefined); }, [step?.kind, setKind]);

  const finish = () => {
    if (hurt || plan?.mode !== "sprint") setView("over");
    else if (plan.recheck) setView("check");
    else go(true);
  };
  const next = () => { if (at + 1 < (plan?.steps.length ?? 0)) setAt(at + 1); else finish(); };

  if (view === "ask" || !plan) return <>
    <Tiles label="Calves and Achilles right now" value={body.calf} onChange={(calf) => change({ calf })}
      items={[{ key: "fine", title: "Fine" }, { key: "stiff", title: "Stiff", note: "1 to 2 / 10" }, { key: "sore", title: "Sore", note: "3 to 4 / 10" }, { key: "painful", title: "Hurts", note: "or limping" }]} />
    <Tiles label="Stiff when you got up today?" value={body.morning} onChange={(morning) => change({ morning })}
      items={[{ key: "short", title: "No, or as usual" }, { key: "long", title: "30+ min", note: "or worse than usual" }]} />
    <Tiles label="Last all-out run" value={body.last} onChange={(value) => change({ last: value })}
      items={[{ key: "recent", title: "0 to 1", note: "days ago" }, { key: "week", title: "2 to 6", note: "days ago" }, { key: "older", title: "7 to 13", note: "days ago" }, { key: "layoff", title: "14+", note: "or never" }]} />
    <Tiles label="On your feet" value={body.feet} onChange={(feet) => change({ feet })}
      items={[{ key: "barefoot", title: "Barefoot" }, { key: "thin", title: "Thin shoes" }, { key: "cushioned", title: "Padded" }]} />
    {body.feet && body.feet !== "cushioned" && <Tiles label="How long have you run like that?" value={body.used === undefined ? undefined : body.used ? "yes" : "no"} onChange={(used) => change({ used: used === "yes" })}
      items={[{ key: "no", title: "Under 3 months" }, { key: "yes", title: "3 months or more" }]} />}
    <Tiles label="Time to warm up" value={minutes} onChange={setMinutes} items={([8, 12, 15] as const).map((key) => ({ key, title: `${key} min` }))} />
    <label className="tick"><input type="checkbox" checked={body.bone} onChange={(event) => change({ bone: event.target.checked })} />One sore spot on a foot, shin or hip bone</label>
    <div className="two">
      <label className="tick"><input type="checkbox" checked={body.cold} onChange={(event) => change({ cold: event.target.checked })} />Cold out</label>
      <label className="tick"><input type="checkbox" checked={body.over40} onChange={(event) => change({ over40: event.target.checked })} />I’m 40 or over</label>
    </div>
    <button type="button" className="key go" disabled={!ready} onClick={() => {
      try { localStorage.setItem(KEY, JSON.stringify({ feet: body.feet, used: body.used, over40: body.over40 })); } catch { /* Storage can be blocked. */ }
      setOverride(false); setAt(0); setHurt(false); setView("plan");
    }}>See my warm-up</button>
    <button type="button" className="link" onClick={onLeave}>Back</button>
  </>;

  if (view === "plan" && plan.mode === "stop") return <>
    <p className="note">{plan.reason} {!body.bone && "Rest it, and try again when walking is comfortable."}</p>
    <p className="note">Get medical help today if you felt a pop, can’t push off or rise onto your toes, or your calf is swollen, hot or red.</p>
    <button type="button" className="key go" onClick={onLeave}>OK</button>
  </>;

  if (view === "plan") return <>
    {plan.reason && <p className="note">{plan.mode === "sprint" ? "Sprinting anyway. " : ""}{plan.reason}</p>}
    <p className="sub">{Math.round(total(plan.steps) / 60)} minutes, one move at a time. {plan.mode === "strides" ? "Relaxed build-ups, no timed sprints." : `Then your ${distance}m sprints.`}</p>
    {plan.mode === "sprint" && <>
      <Tiles label="One thing to feel today" value={focus} onChange={setFocus} items={(Object.keys(FOCUSES) as Focus[]).map((key) => ({ key, title: FOCUSES[key].title }))} />
      <p className="sub">“{FOCUSES[focus].cue}”</p>
    </>}
    <ol className="list">{plan.steps.map(({ name, seconds }) => <li key={name}><span>{name}</span><span>{clock(seconds)}</span></li>)}</ol>
    <button type="button" className="key go" onClick={() => { void unlockSound(); setView("moves"); }}>Start warm-up</button>
    {plan.mode === "strides" && plan.canOverride && <button type="button" className="link" onClick={() => setOverride(true)}>Plan timed sprints anyway</button>}
    {plan.mode === "sprint" && <button type="button" className="link" onClick={() => (plan.recheck ? setView("check") : go(false))}>I’m already warm</button>}
    <button type="button" className="link" onClick={() => setView("ask")}>Change my answers</button>
  </>;

  if (view === "check") return <>
    <p className="note">You started out stiff. Do five slow calf raises on each leg. How do they feel now?</p>
    <button type="button" className="key go" onClick={() => go(true)}>Even and easy</button>
    <button type="button" className="key" onClick={() => setView("over")}>Still stiff or sore</button>
  </>;

  if (view === "over" || !step) return <>
    <p className="note">{hurt ? "Good call stopping. No sprints today. Walk home easy and see how it feels tomorrow morning." : "That’s enough for today. Walk it off, and see how your calves feel tomorrow morning."}</p>
    <button type="button" className="key go" onClick={onLeave}>Done</button>
  </>;

  return <Player key={at} step={step} place={`${at + 1} of ${plan.steps.length}`} next={next} back={at ? () => setAt(at - 1) : undefined}
    stop={() => { sound.hush(); setHurt(true); setView("over"); }} />;
}

function Player({ step, place, next, back, stop }: { step: Step; place: string; next: () => void; back?: () => void; stop: () => void }) {
  const [left, setLeft] = useState(step.seconds);
  const [paused, setPaused] = useState(false);
  // Each step mounts its own player, so this speaks once.
  useEffect(() => { sound.say(`${step.name}. ${step.cue}`); }, []);
  useEffect(() => {
    if (paused) return undefined;
    const end = Date.now() + left * 1000;
    const timer = setInterval(() => setLeft(Math.max(0, Math.ceil((end - Date.now()) / 1000))), 200);
    return () => clearInterval(timer);
    // `left` is where this stretch of the countdown begins; reading it later would restart the clock.
  }, [paused]);
  useEffect(() => { if (left === 0) next(); }, [left]);
  return <>
    <p className="count" role="timer">{clock(left)}</p>
    <p className="note">{step.cue}</p>
    <div className="three">
      <button type="button" className="key" disabled={!back} onClick={back}>Back</button>
      <button type="button" className="key" onClick={() => setPaused(!paused)}>{paused ? "Go on" : "Pause"}</button>
      <button type="button" className="key gold" onClick={next}>Next</button>
    </div>
    <details><summary>Easier version, and why</summary>
      <p>{step.easier}</p><p>{step.why} {step.source && <a href={step.source} target="_blank" rel="noreferrer">Source</a>}</p>
    </details>
    <button type="button" className="link" onClick={stop}>Something hurts</button>
    <p className="sub">{place}</p>
  </>;
}
