import { useState } from "react";
import type { ReadinessResult } from "../src/readiness.ts";
import type { ExerciseSpec, WorkoutTemplate } from "../src/workouts.ts";
import { api } from "./store.ts";

export function Workout({
  today,
  readiness,
  templates,
  starterTemplates,
  onRefresh,
}: {
  today: string;
  readiness: ReadinessResult;
  templates: WorkoutTemplate[];
  starterTemplates: readonly WorkoutTemplate[];
  onRefresh: () => Promise<void>;
}) {
  const allTemplates = [...templates, ...starterTemplates];
  const [selectedId, setSelectedId] = useState(allTemplates[0]?.id ?? "minimal-a");
  const [climbTired, setClimbTired] = useState(false);
  const [done, setDone] = useState<Record<string, boolean>>({});
  const [msg, setMsg] = useState("");

  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newMinutes, setNewMinutes] = useState(35);
  const [newSummary, setNewSummary] = useState("");
  const [rawLines, setRawLines] = useState(
    "Barbell Squat | 4-5 | 5 | Tripod foot, RIR 2 |\nRomanian Deadlift | 3 | 6-8 | 3s slow lower, pause in stretch |\nHeavy Straight-Knee Calf Raise | 3-4 | 10-12 | 3s up / 3s down |",
  );

  const active = allTemplates.find((t) => t.id === selectedId) ?? allTemplates[0];
  const isCustom = templates.some((t) => t.id === active?.id);

  const toggle = (id: string) => setDone((old) => ({ ...old, [id]: !old[id] }));

  const finishWorkout = async () => {
    if (!active) return;
    setMsg("");
    const didCalves = active.exercises.some((ex) => ex.tag === "tendon" && (done[ex.id] || Object.keys(done).length === 0));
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
        max_pain: 0,
        pain_site: "none",
        gait_changed: false,
        rpe: 7,
        notes: climbTired ? "Used climber-tired grip swaps." : "",
      });
      setDone({});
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
              onClick={() => { setSelectedId(t.id); setDone({}); }}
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
          <p className="sub">Format per line: Name | Sets | Reps | Cue | Optional https:// video link</p>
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
            {isCustom && <button type="button" className="link" onClick={() => void removeCustom(active.id)}>Delete</button>}
          </div>
          <p className="sub">{active.summary}</p>
          {active.id === "hangboard" && !readiness.allow.hangboard && (
            <p className="flag-line">Hangboard is on Hold today (fingers, elbows, or sleep flag). Skip or keep feet on the floor.</p>
          )}
          <ol className="ex-list">
            {active.exercises.map((ex) => {
              const springPaused = ex.tag === "spring" && !readiness.allow.plyos;
              const swapText = readiness.insertionalAchilles && ex.insertional_swap
                ? `Insertional swap: ${ex.insertional_swap}`
                : springPaused && ex.insertional_swap
                  ? `Hold mode swap: ${ex.insertional_swap}`
                  : climbTired && ex.climb_tired_swap
                    ? `Climb-tired swap: ${ex.climb_tired_swap}`
                    : "";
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
          <button type="button" className="key go" disabled={readiness.mode === "stop"} onClick={() => void finishWorkout()}>
            {readiness.mode === "stop" ? "Paused in STOP mode" : "Log workout done"}
          </button>
        </section>
      )}
      {msg && <p className="sub" role="status">{msg}</p>}
    </div>
  );
}
