import { useEffect, useState } from "react";
import type { ReadinessResult } from "../src/readiness.ts";
import { clock } from "../src/sprints.ts";
import type { ExerciseSpec, WorkoutTemplate } from "../src/workouts.ts";
import { api } from "./store.ts";

function parseTargetSets(sets: string): number {
  const m = sets.match(/(\d+)\s*$/);
  return Math.max(1, Math.min(8, Number(m?.[1] ?? 3)));
}

function getSwap(ex: ExerciseSpec, readiness: ReadinessResult, climbTired: boolean): string {
  const springPaused = ex.tag === "spring" && !readiness.allow.plyos;
  if (readiness.insertionalAchilles && ex.insertional_swap) return `Insertional swap: ${ex.insertional_swap}`;
  if (springPaused && ex.insertional_swap) return `Hold mode swap: ${ex.insertional_swap}`;
  if (climbTired && ex.climb_tired_swap) return `Climb-tired swap: ${ex.climb_tired_swap}`;
  return "";
}

export function Workout({
  today,
  readiness,
  templates,
  starterTemplates,
  initialTemplateId,
  initialGuided,
  onRefresh,
}: {
  today: string;
  readiness: ReadinessResult;
  templates: WorkoutTemplate[];
  starterTemplates: readonly WorkoutTemplate[];
  initialTemplateId?: string;
  initialGuided?: boolean;
  onRefresh: () => Promise<void>;
}) {
  const allTemplates = [...templates, ...starterTemplates];
  const [selectedId, setSelectedId] = useState(initialTemplateId || allTemplates[0]?.id || "minimal-a");
  const [guided, setGuided] = useState(Boolean(initialGuided));
  const [stepIdx, setStepIdx] = useState(0);
  const [setCounts, setSetCounts] = useState<Record<string, number>>({});
  const [timerEnd, setTimerEnd] = useState<number>(0);
  const [timerLabel, setTimerLabel] = useState("");
  const [, tick] = useState(0);

  const [climbTired, setClimbTired] = useState(false);
  const [done, setDone] = useState<Record<string, boolean>>({});
  const [postPain, setPostPain] = useState(0);
  const [msg, setMsg] = useState("");

  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newMinutes, setNewMinutes] = useState(35);
  const [newSummary, setNewSummary] = useState("");
  const [rawLines, setRawLines] = useState(
    "Barbell Squat | 4-5 | 5 | Tripod foot, RIR 2 |\nRomanian Deadlift | 3 | 6-8 | 3s slow lower, pause in stretch |\nHeavy Straight-Knee Calf Raise | 3-4 | 10-12 | 3s up / 3s down |",
  );

  useEffect(() => {
    if (initialTemplateId) {
      setSelectedId(initialTemplateId);
      setStepIdx(0);
      setSetCounts({});
    }
    if (initialGuided !== undefined) setGuided(initialGuided);
  }, [initialTemplateId, initialGuided]);

  const timerLeft = Math.max(0, Math.ceil((timerEnd - Date.now()) / 1000));
  useEffect(() => {
    if (timerEnd <= Date.now()) return undefined;
    const id = setInterval(() => tick((n) => n + 1), 250);
    return () => clearInterval(id);
  }, [timerEnd]);

  const active = allTemplates.find((t) => t.id === selectedId) ?? allTemplates[0];
  const isCustom = templates.some((t) => t.id === active?.id);
  const currentEx = active?.exercises[Math.min(stepIdx, Math.max(0, (active?.exercises.length ?? 1) - 1))];

  const startTimer = (seconds: number, label: string) => {
    setTimerLabel(label);
    setTimerEnd(Date.now() + seconds * 1000);
  };

  const toggle = (id: string) => setDone((old) => ({ ...old, [id]: !old[id] }));

  const loadIntoEditor = (t: WorkoutTemplate) => {
    setNewName(`${t.name} (Custom)`);
    setNewMinutes(t.minutes);
    setNewSummary(t.summary);
    setRawLines(t.exercises.map((e) => `${e.name} | ${e.sets} | ${e.reps} | ${e.cue} | ${e.video_url ?? ""}`).join("\n"));
    setAdding(true);
  };

  const finishWorkout = async () => {
    if (!active) return;
    setMsg("");
    const didCalves = active.exercises.some(
      (ex) => ex.tag === "tendon" && (done[ex.id] || (setCounts[ex.id] ?? 0) > 0 || Object.keys(done).length === 0),
    );
    const isHang = active.id.includes("hang");
    try {
      await api.saveActivity({
        id: crypto.randomUUID(),
        date: today,
        at: new Date().toISOString(),
        kind: isHang ? "hangboard" : "strength",
        title: active.name,
        minutes: active.minutes,
        distance_m: 0,
        footwear: "other",
        down_climbed: true,
        heavy_calves: !isHang && didCalves,
        max_pain: postPain,
        pain_site: postPain > 0 ? (isHang ? "fingers" : "achilles") : "none",
        gait_changed: false,
        rpe: 7,
        notes: climbTired ? "Used climber-tired grip swaps." : "",
      });
      setDone({});
      setSetCounts({});
      setStepIdx(0);
      setGuided(false);
      setTimerEnd(0);
      await onRefresh();
      setMsg(`Logged "${active.name}" to Today.`);
    } catch {
      setMsg("Could not log workout.");
    }
  };

  const saveCustom = async () => {
    setMsg("");
    const exercises: ExerciseSpec[] = rawLines
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, i) => {
        const [name = "Move", sets = "3", reps = "8", cue = "", video = ""] = line.split("|").map((s) => s.trim());
        const low = name.toLowerCase();
        const tag: ExerciseSpec["tag"] = /calf|hang|crimp/.test(low) ? "tendon"
          : /rdl|nordic|hamstring|slider/.test(low) ? "hamstring"
          : /pogo|jump/.test(low) ? "spring"
          : /pull|scap|elbow|wrist/.test(low) ? "climber"
          : /stretch|plank|mobility/.test(low) ? "mobility" : "strength";
        const spec: ExerciseSpec = { id: `ex-${i + 1}`, name, sets, reps, cue, tag };
        if (video.startsWith("https://")) spec.video_url = video;
        return spec;
      });
    if (!newName.trim() || !exercises.length) {
      setMsg("Add a template name and at least one exercise line.");
      return;
    }
    const id = `custom-${Date.now().toString(36)}`;
    try {
      await api.saveTemplate({
        id,
        name: newName.trim(),
        minutes: newMinutes,
        summary: newSummary.trim() || "Personal minimalist template.",
        exercises,
      });
      await onRefresh();
      setSelectedId(id);
      setAdding(false);
      setNewName("");
      setNewSummary("");
      setMsg("Custom template saved privately to your account.");
    } catch {
      setMsg("Could not save template. Check that any video URL starts with https://.");
    }
  };

  const removeCustom = async (id: string) => {
    await api.deleteTemplate({ id });
    await onRefresh();
    setSelectedId(starterTemplates[0]?.id ?? "minimal-a");
  };

  if (guided && active && currentEx) {
    const totalMoves = active.exercises.length;
    const targetSets = parseTargetSets(currentEx.sets);
    const completedSets = setCounts[currentEx.id] ?? 0;
    const swapText = getSwap(currentEx, readiness, climbTired);
    const isLast = stepIdx >= totalMoves - 1;

    return (
      <div className="panel">
        <section className="card left">
          <div className="row-between">
            <span className="badge small">MOVE {stepIdx + 1} OF {totalMoves}</span>
            <button type="button" className="link" onClick={() => setGuided(false)}>Exit guided</button>
          </div>
          <h2 className="guide-name">{currentEx.name}</h2>
          <p className="guide-rx">{currentEx.sets} sets x {currentEx.reps} reps</p>
          {swapText && <p className="flag-line">{swapText}</p>}
          <p className="mode-reason">{currentEx.cue}</p>
          {currentEx.video_url && (
            <a className="key link-btn" href={currentEx.video_url} target="_blank" rel="noreferrer">
              Watch demo video
            </a>
          )}

          <div className="set-dots" role="group" aria-label="Sets completed">
            {Array.from({ length: targetSets }, (_, i) => {
              const filled = i < completedSets;
              return (
                <button
                  key={i}
                  type="button"
                  className={`set-dot ${filled ? "is-filled" : ""}`}
                  onClick={() => {
                    const next = filled && i === completedSets - 1 ? i : i + 1;
                    setSetCounts((old) => ({ ...old, [currentEx.id]: next }));
                    if (next > completedSets) {
                      startTimer(active.id === "hangboard" ? 120 : 90, "Rest");
                    }
                  }}
                >
                  Set {i + 1}
                </button>
              );
            })}
          </div>

          <div className="timer-box">
            {timerLeft > 0 ? (
              <div className="row-between">
                <span>{timerLabel}: <strong className="timer-num">{clock(timerLeft)}</strong></span>
                <button type="button" className="mini-key" onClick={() => setTimerEnd(0)}>Clear</button>
              </div>
            ) : (
              <div className="timer-btns">
                {active.id === "hangboard" ? (
                  <>
                    <button type="button" className="mini-key" onClick={() => startTimer(10, "Hang")}>10s hang</button>
                    <button type="button" className="mini-key" onClick={() => startTimer(120, "Rest")}>2m rest</button>
                    <button type="button" className="mini-key" onClick={() => startTimer(180, "Rest")}>3m rest</button>
                  </>
                ) : (
                  <>
                    <button type="button" className="mini-key" onClick={() => startTimer(60, "Rest")}>60s</button>
                    <button type="button" className="mini-key" onClick={() => startTimer(90, "Rest")}>90s</button>
                    <button type="button" className="mini-key" onClick={() => startTimer(120, "Rest")}>2m</button>
                  </>
                )}
              </div>
            )}
          </div>

          {isLast && (
            <label className="field">
              Worst tendon pain during session (0-10)
              <input type="number" min={0} max={10} value={postPain} onChange={(e) => setPostPain(Number(e.target.value))} />
            </label>
          )}

          <div className="two">
            <button
              type="button"
              className="key"
              disabled={stepIdx === 0}
              onClick={() => { setStepIdx((i) => Math.max(0, i - 1)); setTimerEnd(0); }}
            >
              Prev
            </button>
            {isLast ? (
              <button type="button" className="key go small-go" onClick={() => void finishWorkout()}>
                Finish & log
              </button>
            ) : (
              <button
                type="button"
                className="key go small-go"
                onClick={() => {
                  setDone((old) => ({ ...old, [currentEx.id]: true }));
                  setStepIdx((i) => Math.min(totalMoves - 1, i + 1));
                  setTimerEnd(0);
                }}
              >
                Next move
              </button>
            )}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="panel">
      <div className="card left">
        <div className="row-between">
          <h2>Minimalist workouts</h2>
          <button type="button" className="mini-key" onClick={() => setAdding((v) => !v)}>{adding ? "Close" : "+ New"}</button>
        </div>
        <p className="sub">Efficiency for health and durability, ~35 to 40 min. Adapts live to today's mode ({readiness.mode.toUpperCase()}).</p>
        <div className="template-pills">
          {allTemplates.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`pill ${t.id === active?.id ? "is-active" : ""}`}
              onClick={() => { setSelectedId(t.id); setDone({}); setStepIdx(0); }}
            >
              {t.name}
            </button>
          ))}
        </div>
        <label className="tick">
          <input type="checkbox" checked={climbTired} onChange={(e) => setClimbTired(e.target.checked)} />
          Forearms / fingers tired from climbing (auto-swap grip lifts)
        </label>
      </div>

      {adding && (
        <section className="card left">
          <h2>Save private custom template</h2>
          <p className="sub">Line format: Name | Sets | Reps | Cue | Optional https:// video link</p>
          <div className="two">
            <label className="field">Name<input type="text" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="My Minimalist Day 1" /></label>
            <label className="field">Minutes<input type="number" min={5} max={180} value={newMinutes} onChange={(e) => setNewMinutes(Number(e.target.value))} /></label>
          </div>
          <label className="field">Summary<input type="text" value={newSummary} onChange={(e) => setNewSummary(e.target.value)} placeholder="Focus and notes..." /></label>
          <label className="field">Exercises<textarea rows={6} value={rawLines} onChange={(e) => setRawLines(e.target.value)} /></label>
          <button type="button" className="key go" onClick={() => void saveCustom()}>Save template</button>
        </section>
      )}

      {active && (
        <section className="card left">
          <div className="row-between">
            <h2>{active.name} ({active.minutes}m)</h2>
            <div className="row-actions">
              <button type="button" className="link" onClick={() => loadIntoEditor(active)}>Customize</button>
              {isCustom && <button type="button" className="link" onClick={() => void removeCustom(active.id)}>Delete</button>}
            </div>
          </div>
          <p className="sub">{active.summary}</p>
          {active.id === "hangboard" && !readiness.allow.hangboard && (
            <p className="flag-line">Hangboard is on Hold today (fingers, elbows, or sleep flag). Skip or keep feet on the floor.</p>
          )}
          <button
            type="button"
            className="key go small-go"
            disabled={readiness.mode === "stop"}
            onClick={() => { setStepIdx(0); setSetCounts({}); setGuided(true); }}
          >
            {readiness.mode === "stop" ? "Paused in STOP mode" : "Start guided flow (1 move at a time)"}
          </button>
          <ol className="ex-list">
            {active.exercises.map((ex) => {
              const swapText = getSwap(ex, readiness, climbTired);
              return (
                <li key={ex.id} className={done[ex.id] ? "ex-done" : ""}>
                  <label className="ex-head">
                    <input type="checkbox" checked={Boolean(done[ex.id])} onChange={() => toggle(ex.id)} />
                    <strong>{ex.name}</strong>
                    <span className="ex-rx">{ex.sets} x {ex.reps}</span>
                  </label>
                  {swapText && <p className="flag-line">{swapText}</p>}
                  <p className="ex-cue">
                    {ex.cue}
                    {ex.video_url && <> <a href={ex.video_url} target="_blank" rel="noreferrer">Demo video</a></>}
                  </p>
                </li>
              );
            })}
          </ol>
          <button type="button" className="key gold" disabled={readiness.mode === "stop"} onClick={() => void finishWorkout()}>
            Quick-log completed
          </button>
        </section>
      )}
      {msg && <p className="sub" role="status">{msg}</p>}
    </div>
  );
}
