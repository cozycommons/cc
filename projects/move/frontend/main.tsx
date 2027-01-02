import { mountWithCanvas } from "@cozy/canvas/mount";
import { createAgent, registerTools } from "@ui-sdk/react/agent";
import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { PixelCanvas } from "../../commons/web/src/chefs/PixelStage.jsx";
import { drawRace } from "../../commons/web/src/sprint/trackScene.js";
import type { Checkin, Rep, SharingSettings } from "../src/app.ts";
import { DISTANCES, type Distance, type Goal, MAX_REPS, MAX_REST, REST_STEP, clock, planFor, seconds } from "../src/sprints.ts";
import { type Body, type Step, flared, settleFor } from "../src/warmup.ts";
import type { WorkoutTemplate } from "../src/workouts.ts";
import { Observe } from "./Observe.tsx";
import { Tiles } from "./Tiles.tsx";
import { type DashboardData, type NextAction, Today } from "./Today.tsx";
import { type View, Warmup } from "./Warmup.tsx";
import { Workout } from "./Workout.tsx";
import { api, change, checksWithWaiting, flush, open, waiting, withWaiting } from "./store.ts";
import { type Phase, type Plan, useSession } from "./useSession.ts";
import "./style.css";

type Tab = "today" | "workout" | "sprints" | "observe";

const GOALS: Record<Goal, { title: string; note: string }> = {
  faster: { title: "Get faster", note: "few, long rests" },
  fitter: { title: "Get fitter", note: "more, short rests" },
};
const CALLS: Record<Phase, string> = {
  off: "Who’s fast?", ready: "Get to the line!", marks: "On your marks", set: "Set", go: "Go!", rest: "Breathe!", paused: "Ready again?", done: "Good work!",
};
const SCENES: Record<Phase, string> = { off: "idle", ready: "ready", marks: "marks", set: "set", go: "go", rest: "idle", paused: "idle", done: "done" };

function useNow(run: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!run) return undefined;
    const timer = setInterval(() => tick((n) => n + 1), 50);
    return () => clearInterval(timer);
  }, [run]);
}

function Stepper({ label, text, less, more }: { label: string; text: string; less?: () => void; more?: () => void }) {
  return (
    <div className="stepper" role="group" aria-label={label}>
      <button type="button" className="key" aria-label={`Less ${label.toLowerCase()}`} disabled={!less} onClick={less}>−</button>
      <output>{text}<small>{label}</small></output>
      <button type="button" className="key" aria-label={`More ${label.toLowerCase()}`} disabled={!more} onClick={more}>+</button>
    </div>
  );
}

function Reps({ reps, drop }: { reps: Rep[]; drop: (n: number) => void }) {
  const best = Math.min(...reps.map((rep) => rep.ms));
  return (
    <ol className="list">
      {reps.map((rep, i) => (
        <li key={rep.n} className={rep.ms === best ? "is-best" : ""}>
          <span>Sprint {i + 1}</span><span>{seconds(rep.ms)}</span>
          <button type="button" aria-label={`Delete sprint ${i + 1}`} onClick={() => drop(rep.n)}>×</button>
        </li>
      ))}
    </ol>
  );
}

// Warm-up moves reuse the race: jogging for the running parts, crouch and rise for the slow ones.
function drawMove(px: unknown, value: unknown) {
  const frame = value as { tick: number; since: number };
  drawRace(px, { ...frame, phase: frame.tick % 32 < 16 ? "marks" : "set", since: frame.since === 99 ? 99 : frame.tick % 16 });
}

function lastSprint(reps: Rep[]): Body["last"] | undefined {
  if (!reps.length) return undefined;
  const days = (Date.now() - Math.max(...reps.map((rep) => Date.parse(rep.started_at)))) / 86_400_000;
  return days < 2 ? "recent" : days < 7 ? "week" : days < 14 ? "older" : "layoff";
}

const VIEWS: Record<View, string> = { ask: "How’s the body?", plan: "Today’s plan", moves: "", check: "Quick check", over: "All done!" };

function slowdown(reps: Rep[]) {
  if (reps.length < 2) return "";
  const percent = Math.round((reps.at(-1)!.ms / Math.min(...reps.map((rep) => rep.ms)) - 1) * 100);
  return percent < 1 ? "Your last sprint was your best." : `Your last sprint was ${percent}% slower than your best.`;
}

function History({ reps }: { reps: Rep[] }) {
  const sessions = [...Map.groupBy(reps, (rep) => rep.session_id).values()].sort((a, b) => b[0].started_at.localeCompare(a[0].started_at)).slice(0, 8);
  if (!sessions.length) return null;
  return (
    <section>
      <h2>Your sprints</h2>
      <ol className="list">
        {sessions.map((session) => (
          <li key={session[0].session_id}>
            <span>{new Date(session[0].started_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>
            <span>{session.length} x {session[0].distance}m</span>
            <span>{seconds(Math.min(...session.map((rep) => rep.ms)))}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

interface FullDashboard extends DashboardData {
  templates: WorkoutTemplate[];
  starterTemplates: readonly WorkoutTemplate[];
  sharing: SharingSettings;
}

function App() {
  const [tab, setTab] = useState<Tab>("today");
  const [launchWorkout, setLaunchWorkout] = useState<{ templateId?: string; guided?: boolean }>({});
  const [plan, setPlan] = useState<Plan>({ distance: 100, goal: "faster", ...planFor("faster", 100) });
  const [history, setHistory] = useState<Rep[]>([]);
  const [checkins, setCheckins] = useState<Checkin[]>([]);
  const [bests, setBests] = useState<Map<number, number>>(new Map());
  const [dash, setDash] = useState<FullDashboard | null>(null);
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    const sent = await flush();
    try {
      const [saved, nextDash] = await Promise.all([api.history({}), api.dashboard({})]);
      setHistory(withWaiting(saved.reps));
      setCheckins(checksWithWaiting(saved.checkins));
      setBests(new Map(saved.bests.map(({ distance, ms }) => [distance, ms])));
      setDash(nextDash);
      setNotice(sent ? "" : "Some times are only on this phone for now.");
    } catch {
      setHistory((old) => withWaiting(old));
      setNotice(waiting() ? "No connection. New times are safe on this phone." : "Couldn’t load your past sessions.");
    }
  }, []);
  useEffect(() => {
    void open().then(load);
    window.addEventListener("online", load);
    return () => window.removeEventListener("online", load);
  }, [load]);

  const [warming, setWarming] = useState<View>();
  const [move, setMove] = useState<Step["kind"]>();
  const session = useSession((distance) => bests.get(distance));
  const { phase, reps } = session;
  useEffect(() => { if (phase === "off" || phase === "done") void load(); }, [phase, load]);
  useNow(phase === "go" || phase === "rest");

  const check = (session_id: string, moment: Checkin["moment"], level: number) => {
    const next: Checkin = { session_id, moment, level, at: new Date().toISOString() };
    setCheckins((old) => [next, ...old.filter((other) => other.session_id !== session_id || other.moment !== moment)]);
    void change({ check: next });
  };
  const answer = (session_id: string, moment: Checkin["moment"]) => checkins.find((other) => other.session_id === session_id && other.moment === moment)?.level;
  const latest = history.reduce<Rep | undefined>((newest, rep) => (!newest || rep.started_at > newest.started_at ? rep : newest), undefined);
  // Tendons often complain the next day, so ask once a night has passed.
  const askMorning = latest && new Date(latest.started_at).toDateString() !== new Date().toDateString()
    && Date.now() - Date.parse(latest.started_at) < 3 * 86_400_000 && answer(latest.session_id, "morning") === undefined;

  const choose = (next: { distance?: Distance; goal?: Goal }) => {
    const distance = next.distance ?? plan.distance;
    const goal = next.goal ?? plan.goal;
    setPlan({ distance, goal, ...planFor(goal, distance) });
  };
  const left = Math.max(0, Math.ceil((session.restUntil - Date.now()) / 1000));
  const best = bests.get(plan.distance);
  const warm = phase === "off" ? warming : undefined;
  const activeSprint = phase !== "off" || Boolean(warm);
  const call = warm === "moves" ? { raise: "Warm up!", move: "Slow and easy", drill: "Tall and light", build: "Build up!" }[move ?? "raise"]
    : warm ? VIEWS[warm] : phase === "rest" && session.beaten ? "New best!" : CALLS[phase];
  const running = move === "raise" || move === "build";

  return (
    <main data-phase={phase} onPointerDown={phase === "go" ? session.stop : undefined}>
      <h1>Cozy Move</h1>
      {!activeSprint && (
        <nav className="nav-tabs" aria-label="Views">
          {([
            ["today", "Today"],
            ["workout", "Workout"],
            ["sprints", "Sprints"],
            ["observe", "Observe"],
          ] as const).map(([key, label]) => (
            <button key={key} type="button" className={`nav-tab ${tab === key ? "is-active" : ""}`} onClick={() => setTab(key)}>
              {label}
            </button>
          ))}
        </nav>
      )}

      {!activeSprint && tab === "today" && dash && (
        <Today
          data={dash}
          allTemplates={[...dash.templates, ...dash.starterTemplates]}
          onRefresh={load}
          onGoNext={(target: NextAction["target"]) => {
            if (target.tab === "workout") {
              setLaunchWorkout({ templateId: target.templateId, guided: target.guided });
              setTab("workout");
            } else if (target.tab === "sprints") {
              setTab("sprints");
            }
          }}
        />
      )}

      {!activeSprint && tab === "workout" && dash && (
        <Workout
          today={dash.today}
          readiness={dash.readiness}
          templates={dash.templates}
          starterTemplates={dash.starterTemplates}
          initialTemplateId={launchWorkout.templateId}
          initialGuided={launchWorkout.guided}
          onRefresh={load}
        />
      )}

      {!activeSprint && tab === "observe" && dash && <Observe sharing={dash.sharing} onRefresh={load} />}

      {(activeSprint || tab === "sprints") && <>
        <p className="say" role="status">{call}</p>
        {warm !== "ask" && warm !== "plan" && <div className="stage">
          <PixelCanvas draw={move && !running ? drawMove : drawRace} frame={{ phase: running ? "go" : SCENES[phase], winner: session.beaten ? "fish" : "steak" }} bump={`${phase}:${move}`} label="A pixel fish and steak in sneakers on a running track" />
        </div>}

        {warm && <Warmup distance={plan.distance} last={lastSprint(history)} flared={flared(checkins, Date.now())} view={warm} setView={setWarming} setKind={setMove} onLeave={() => setWarming(undefined)}
          onSprint={(warmed, cue) => { setWarming(undefined); void session.begin({ ...plan, cue }, warmed ? settleFor(plan.distance) : 0); }} />}

        {phase === "off" && !warm && <>
          {dash && !dash.readiness.allow.sprints && (
            <p className="note">Today's check-in is {dash.readiness.mode.toUpperCase()}: {dash.readiness.reason}</p>
          )}
          {askMorning && <Tiles label="Calves and feet since your last sprints?" onChange={(level) => check(latest.session_id, "morning", level)}
            items={[{ key: 0, title: "Back to normal" }, { key: 1, title: "Worse", note: "stiffer or sorer" }]} />}
          <Tiles label="Distance" value={plan.distance} onChange={(distance) => choose({ distance })} items={DISTANCES.map((key) => ({ key, title: `${key}m` }))} />
          <Tiles label="Goal" value={plan.goal} onChange={(goal) => choose({ goal })} items={(Object.keys(GOALS) as Goal[]).map((key) => ({ key, ...GOALS[key] }))} />
          <div className="two">
            <Stepper label="Sprints" text={String(plan.reps)}
              less={plan.reps > 1 ? () => setPlan({ ...plan, reps: plan.reps - 1 }) : undefined}
              more={plan.reps < MAX_REPS ? () => setPlan({ ...plan, reps: plan.reps + 1 }) : undefined} />
            <Stepper label="Rest" text={clock(plan.rest)}
              less={plan.rest > REST_STEP ? () => setPlan({ ...plan, rest: plan.rest - REST_STEP }) : undefined}
              more={plan.rest < MAX_REST ? () => setPlan({ ...plan, rest: plan.rest + REST_STEP }) : undefined} />
          </div>
          <p className="problem" role="alert">{session.problem}</p>
          <button type="button" className="key go" onClick={() => setWarming("ask")}>Start</button>
          {best !== undefined && <p className="sub">Your {plan.distance}m best: {seconds(best)}</p>}
          <History reps={history} />
        </>}

        {["ready", "marks", "set"].includes(phase) && <>
          <p className="sub">Sprint {reps.length + 1} of {session.plan?.reps}. Keep the phone in your hand.</p>
          <p className="sub">At the finish, tap anywhere.</p>
          <button type="button" className="key" onClick={session.finish}>Cancel</button>
        </>}

        {phase === "go" && <>
          <p className="count" role="timer">{seconds(Math.max(0, performance.now() - session.gunAt))}</p>
          <button type="button" className="key gold tap" onClick={session.stop}>Tap anywhere to stop</button>
        </>}

        {phase === "rest" && <div className="after">
          <p className="count" role="timer">{clock(left)}</p>
          <p className="sub">{reps.length ? "Walk back." : "Keep moving gently."} Sprint {reps.length + 1} of {session.plan?.reps} starts by itself.</p>
          <Reps reps={reps} drop={session.drop} />
          <div className="two">
            <button type="button" className="key" onClick={session.more}>1 more minute</button>
            <button type="button" className="key gold" onClick={session.goNow}>I’m ready</button>
          </div>
          <button type="button" className="link" onClick={session.finish}>End session</button>
        </div>}

        {phase === "paused" && <>
          <p className="sub">The start stopped because this page was hidden.</p>
          <button type="button" className="key go" onClick={() => void session.resume()}>Go to the line</button>
          <button type="button" className="link" onClick={session.finish}>End session</button>
        </>}

        {phase === "done" && <div className="after">
          {reps.length > 0 && <p className="count">{seconds(Math.min(...reps.map((rep) => rep.ms)))}</p>}
          <p className="sub">Best of today’s {session.plan?.distance}m, timed by hand. {slowdown(reps)}</p>
          <Tiles label="Worst calf or foot pain while running" value={answer(session.sessionId, "after")} onChange={(level) => check(session.sessionId, "after", level)}
            items={[{ key: 0, title: "None" }, { key: 1, title: "1 to 2" }, { key: 2, title: "3 to 4" }, { key: 3, title: "5+" }]} />
          {(answer(session.sessionId, "after") ?? 0) >= 2 && <p className="note">Thanks. Take it easy for a few days, and no barefoot sprints until mornings feel normal. If it hurts to walk, get it checked.</p>}
          <Reps reps={reps} drop={session.drop} />
          <button type="button" className="key go" onClick={session.close}>Done</button>
        </div>}
      </>}
      <p className="sub" role="status">{notice}</p>
    </main>
  );
}

const root = document.getElementById("root");
void mountWithCanvas({
  root,
  loadCanvas: () => import("./canvas.ts"),
  renderApp: () => {
    if (root) createRoot(root).render(<App />);
    if ("modelContext" in document) {
      registerTools(createAgent(), { allow: (step) => !step.confirm || window.confirm(step.confirm) });
    }
  },
});
