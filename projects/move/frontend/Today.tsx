import { useState } from "react";
import type { Activity, ActivityKind, ExposureLedgers, Footwear, MorningLog, ReadinessResult, TissueSite } from "../src/readiness.ts";
import { TISSUE_SITES } from "../src/readiness.ts";
import type { WorkoutTemplate } from "../src/workouts.ts";
import { Tiles } from "./Tiles.tsx";
import { api } from "./store.ts";

export interface DashboardData {
  today: string;
  readiness: ReadinessResult;
  ledgers: ExposureLedgers;
  mornings: MorningLog[];
  activities: Activity[];
}

export interface NextAction {
  title: string;
  subtitle: string;
  cta: string;
  target: { tab: "workout"; templateId: string; guided: boolean } | { tab: "sprints" } | { tab: "today"; action: "morning" | "rest" };
}

const SITE_LABELS: Record<TissueSite, string> = {
  achilles: "Achilles",
  heel: "Heel bone",
  foot: "Foot",
  shin: "Shin",
  knee: "Knee",
  fingers: "Fingers",
  elbows: "Elbows",
  shoulders: "Shoulders",
};

const MODE_LABEL: Record<ReadinessResult["mode"], string> = {
  build: "BUILD",
  hold: "HOLD",
  deload: "DELOAD",
  rehab: "REHAB",
  stop: "STOP",
};

const BASIS_LABEL: Record<ReadinessResult["basis"], string> = {
  proven: "Proven",
  pattern: "Pattern",
  coaching: "Coaching Default",
};

export function pickNextAction(
  data: DashboardData,
  allTemplates: readonly WorkoutTemplate[],
): NextAction {
  const { today, readiness, ledgers, mornings, activities } = data;
  const hasToday = mornings.some((m) => m.date === today);
  if (!hasToday) {
    return {
      title: "1. Morning check-in (15s)",
      subtitle: "Tell the app how your first steps felt so it picks today's safe mode.",
      cta: "Check in now",
      target: { tab: "today", action: "morning" },
    };
  }
  if (readiness.mode === "stop") {
    return {
      title: "Rest & get assessed",
      subtitle: "Bone or sudden-pop flag active. Skip running, jumping, and heavy lifting today.",
      cta: "Review safety note",
      target: { tab: "today", action: "rest" },
    };
  }
  const doneToday = activities.some((a) => a.date === today);
  if (doneToday) {
    return {
      title: "Session logged for today",
      subtitle: "Nice work. Easy walking or rest now; let tomorrow morning tell us how tissues absorbed it.",
      cta: "Log another session",
      target: { tab: "today", action: "rest" },
    };
  }

  const lastStrength = activities.find((a) => a.kind === "strength");
  const didDayA = lastStrength && /day a|day 1|squat/i.test(lastStrength.title);
  const dayA = allTemplates.find((t) => t.id === "minimal-a") ?? allTemplates[0];
  const dayB = allTemplates.find((t) => t.id === "minimal-b") ?? allTemplates[1] ?? dayA;
  const nextLift = didDayA && dayB ? dayB : dayA;

  if (readiness.mode === "rehab" || readiness.mode === "deload") {
    return {
      title: `Gentle strength: ${nextLift?.name ?? "Tendon armor"}`,
      subtitle: readiness.insertionalAchilles
        ? "Auto-swapped to flat-floor calves and zero jumps. Keep sets halved at the same weight."
        : "Auto-swapped to slow loading (jumps and sprints paused).",
      cta: "Start guided workout",
      target: { tab: "workout", templateId: nextLift?.id ?? "minimal-a", guided: true },
    };
  }

  if (ledgers.calfMaintenanceDue && nextLift) {
    return {
      title: `Tendon maintenance due: ${nextLift.name}`,
      subtitle: `${ledgers.daysSinceHeavyCalves} days since heavy calves. One ~35 min session keeps Achilles stiffness locked in.`,
      cta: "Start guided workout",
      target: { tab: "workout", templateId: nextLift.id, guided: true },
    };
  }

  if (readiness.allow.sprints && lastStrength && lastStrength.date >= today.slice(0, 8)) {
    // Offer next lift if no lift in 3+ days, otherwise sprints or next lift
    const daysSinceLift = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${lastStrength.date}T00:00:00Z`)) / 86_400_000);
    if (daysSinceLift <= 2) {
      return {
        title: "Track sprints (Build mode)",
        subtitle: "48h impact window is clear. Warm up with gradual 65% -> 75% -> 85% build-ups in snug laced shoes.",
        cta: "Open Sprint session",
        target: { tab: "sprints" },
      };
    }
  }

  return {
    title: `Next up: ${nextLift?.name ?? "Minimalist Day A"}`,
    subtitle: `${nextLift?.minutes ?? 38} min guided flow with timers, auto-swaps, and demo cues.`,
    cta: "Start guided workout",
    target: { tab: "workout", templateId: nextLift?.id ?? "minimal-a", guided: true },
  };
}

function ScoreRow({ label, value, baseline, onChange }: { label: string; value: number; baseline: number; onChange: (n: number) => void }) {
  return (
    <div className="score-row">
      <span className="score-name">{label}<small>base {baseline}</small></span>
      <div className="score-ctl">
        <button type="button" className="mini-key" aria-label={`Less ${label}`} disabled={value <= 0} onClick={() => onChange(Math.max(0, value - 1))}>-</button>
        <output className={value - baseline >= 2 ? "is-best" : ""}>{value}</output>
        <button type="button" className="mini-key" aria-label={`More ${label}`} disabled={value >= 10} onClick={() => onChange(Math.min(10, value + 1))}>+</button>
      </div>
    </div>
  );
}

export function Today({
  data,
  allTemplates,
  onRefresh,
  onGoNext,
}: {
  data: DashboardData;
  allTemplates: readonly WorkoutTemplate[];
  onRefresh: () => Promise<void>;
  onGoNext: (target: NextAction["target"]) => void;
}) {
  const { today, readiness, ledgers, mornings, activities } = data;
  const existingToday = mornings.find((m) => m.date === today);
  const nextUp = pickNextAction(data, allTemplates);

  const [openCheck, setOpenCheck] = useState(!existingToday);
  const [scores, setScores] = useState<Record<TissueSite, number>>(() => ({
    achilles: existingToday?.achilles ?? 0,
    heel: existingToday?.heel ?? 0,
    foot: existingToday?.foot ?? 0,
    shin: existingToday?.shin ?? 0,
    knee: existingToday?.knee ?? 0,
    fingers: existingToday?.fingers ?? 0,
    elbows: existingToday?.elbows ?? 0,
    shoulders: existingToday?.shoulders ?? 0,
  }));
  const [sleep, setSleep] = useState<number>(existingToday?.sleep_hours ?? 7.5);
  const [boneFocal, setBoneFocal] = useState(existingToday?.bone_focal ?? false);
  const [restNight, setRestNight] = useState(existingToday?.rest_night_pain ?? false);
  const [limpPop, setLimpPop] = useState(existingToday?.limp_or_pop ?? false);
  const [pulleySharp, setPulleySharp] = useState(existingToday?.finger_pulley_sharp ?? false);
  const [savingMorning, setSavingMorning] = useState(false);

  const [openLog, setOpenLog] = useState(false);
  const [kind, setKind] = useState<ActivityKind>("run");
  const [title, setTitle] = useState("Transport run");
  const [minutes, setMinutes] = useState(20);
  const [distanceM, setDistanceM] = useState(3000);
  const [footwear, setFootwear] = useState<Footwear>("zero_drop");
  const [downClimbed, setDownClimbed] = useState(true);
  const [heavyCalves, setHeavyCalves] = useState(false);
  const [maxPain, setMaxPain] = useState(0);
  const [painSite, setPainSite] = useState<Activity["pain_site"]>("none");
  const [gaitChanged, setGaitChanged] = useState(false);
  const [rpe, setRpe] = useState(5);
  const [notes, setNotes] = useState("");
  const [msg, setMsg] = useState("");

  const submitMorning = async (allClear = false) => {
    setSavingMorning(true);
    setMsg("");
    try {
      await api.saveMorning(
        allClear
          ? {
              date: today,
              achilles: 0, heel: 0, foot: 0, shin: 0, knee: 0, fingers: 0, elbows: 0, shoulders: 0,
              sleep_hours: 7.5, bone_focal: false, rest_night_pain: false, limp_or_pop: false, finger_pulley_sharp: false,
            }
          : {
              date: today,
              ...scores,
              sleep_hours: sleep,
              bone_focal: boneFocal,
              rest_night_pain: restNight,
              limp_or_pop: limpPop,
              finger_pulley_sharp: pulleySharp,
            },
      );
      if (allClear) {
        setScores({ achilles: 0, heel: 0, foot: 0, shin: 0, knee: 0, fingers: 0, elbows: 0, shoulders: 0 });
        setSleep(7.5);
        setBoneFocal(false);
        setRestNight(false);
        setLimpPop(false);
        setPulleySharp(false);
      }
      await onRefresh();
      setOpenCheck(false);
      setMsg(allClear ? "Logged all-clear morning." : "Morning check-in saved.");
    } catch {
      setMsg("Could not save morning check-in.");
    } finally {
      setSavingMorning(false);
    }
  };

  const selectKind = (next: ActivityKind) => {
    setKind(next);
    if (next === "run") { setTitle("Transport run"); setFootwear("zero_drop"); setDistanceM(3000); setMinutes(20); }
    else if (next === "climb") { setTitle("Bouldering session"); setFootwear("climbing"); setDistanceM(0); setMinutes(75); setDownClimbed(true); }
    else if (next === "hangboard") { setTitle("20mm hangboard"); setFootwear("other"); setDistanceM(0); setMinutes(15); }
    else if (next === "strength") { setTitle("Minimalist strength + armor"); setFootwear("other"); setDistanceM(0); setMinutes(38); setHeavyCalves(true); }
    else { setTitle("Track sprints"); setFootwear("cushioned"); setDistanceM(300); setMinutes(30); }
  };

  const submitActivity = async () => {
    setMsg("");
    try {
      await api.saveActivity({
        id: crypto.randomUUID(),
        date: today,
        at: new Date().toISOString(),
        kind,
        title: title.trim() || kind,
        minutes: Math.max(1, minutes),
        distance_m: kind === "run" || kind === "sprint" ? Math.max(0, distanceM) : 0,
        footwear,
        down_climbed: downClimbed,
        heavy_calves: heavyCalves,
        max_pain: maxPain,
        pain_site: maxPain > 0 ? painSite : "none",
        gait_changed: gaitChanged,
        rpe,
        notes: notes.trim(),
      });
      setOpenLog(false);
      setNotes("");
      await onRefresh();
      setMsg("Activity logged.");
    } catch {
      setMsg("Could not save activity.");
    }
  };

  const removeActivity = async (id: string) => {
    await api.deleteActivity({ id });
    await onRefresh();
  };

  const handleNextClick = () => {
    if (nextUp.target.tab === "today") {
      if (nextUp.target.action === "morning") setOpenCheck(true);
      else setOpenLog(true);
      return;
    }
    onGoNext(nextUp.target);
  };

  return (
    <div className="panel">
      <section className={`mode-card mode-${readiness.mode}`}>
        <div className="mode-top">
          <span className="badge">{MODE_LABEL[readiness.mode]}</span>
          <span className="basis">{BASIS_LABEL[readiness.basis]}</span>
        </div>
        <h2 className="next-title">{nextUp.title}</h2>
        <p className="mode-reason">{nextUp.subtitle}</p>
        <p className="sub">{readiness.reason}</p>
        {readiness.insertionalAchilles && (
          <p className="flag-line">Insertional heel-bone branch active: flat-floor calves only, zero calf stretches, pause zero-drop runs.</p>
        )}
        {readiness.pulleyStop && (
          <p className="flag-line">A2 pulley guard active: stop crimping and hangboarding until cleared.</p>
        )}
        {!existingToday ? (
          <div className="two">
            <button type="button" className="key go small-go" disabled={savingMorning} onClick={() => void submitMorning(true)}>
              All clear (0s)
            </button>
            <button type="button" className="key gold" onClick={() => setOpenCheck(true)}>
              Log stiffness
            </button>
          </div>
        ) : (
          <button type="button" className="key go small-go" onClick={handleNextClick}>
            {nextUp.cta}
          </button>
        )}
        <div className="allow-strip">
          <span>Sprints: {readiness.allow.sprints ? "OK" : "Hold"}</span>
          <span>Zero-drop: {readiness.allow.zeroDropRun ? "OK" : "Pause"}</span>
          <span>Hangboard: {readiness.allow.hangboard ? "OK" : "Hold"}</span>
        </div>
      </section>

      <div className="two">
        <button type="button" className="key" onClick={() => setOpenCheck((v) => !v)}>
          {existingToday ? (openCheck ? "Hide morning" : "Edit morning") : "Detailed check-in"}
        </button>
        <button type="button" className="key gold" onClick={() => setOpenLog((v) => !v)}>
          {openLog ? "Close log" : "+ Log run / climb"}
        </button>
      </div>

      {openCheck && (
        <section className="card left">
          <h2>First steps out of bed ({today})</h2>
          <p className="sub">0 = normal, 10 = worst. Baseline stays frozen at healthy Build mornings.</p>
          <div className="score-grid">
            {TISSUE_SITES.map((site) => (
              <ScoreRow
                key={site}
                label={SITE_LABELS[site]}
                value={scores[site]}
                baseline={readiness.baseline[site]}
                onChange={(n) => setScores((old) => ({ ...old, [site]: n }))}
              />
            ))}
          </div>
          <Tiles
            label="Last night's sleep"
            value={sleep}
            onChange={setSleep}
            items={[
              { key: 5, title: "<6h" },
              { key: 6.5, title: "6-7h" },
              { key: 7.5, title: "7-8h" },
              { key: 8.5, title: "8h+" },
            ]}
          />
          <div className="flags">
            <label className="tick"><input type="checkbox" checked={boneFocal} onChange={(e) => setBoneFocal(e.target.checked)} />One-fingertip bone spot</label>
            <label className="tick"><input type="checkbox" checked={restNight} onChange={(e) => setRestNight(e.target.checked)} />Pain at rest or night</label>
            <label className="tick"><input type="checkbox" checked={limpPop} onChange={(e) => setLimpPop(e.target.checked)} />Limp or sudden pop</label>
            <label className="tick"><input type="checkbox" checked={pulleySharp} onChange={(e) => setPulleySharp(e.target.checked)} />Sharp palm-side finger base</label>
          </div>
          <button type="button" className="key go" disabled={savingMorning} onClick={() => void submitMorning(false)}>
            {savingMorning ? "Saving..." : "Save morning check-in"}
          </button>
        </section>
      )}

      {openLog && (
        <section className="card left">
          <h2>Log session</h2>
          <Tiles
            label="Type"
            value={kind}
            onChange={selectKind}
            items={[
              { key: "run", title: "Run" },
              { key: "climb", title: "Climb" },
              { key: "strength", title: "Lift" },
              { key: "hangboard", title: "Hang" },
              { key: "sprint", title: "Sprint" },
            ]}
          />
          <label className="field">Title<input type="text" value={title} onChange={(e) => setTitle(e.target.value)} /></label>
          <div className="two">
            <label className="field">Minutes<input type="number" min={1} max={600} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} /></label>
            {(kind === "run" || kind === "sprint") ? (
              <label className="field">Meters<input type="number" min={0} step={100} value={distanceM} onChange={(e) => setDistanceM(Number(e.target.value))} /></label>
            ) : (
              <label className="field">Effort (1-10)<input type="number" min={1} max={10} value={rpe} onChange={(e) => setRpe(Number(e.target.value))} /></label>
            )}
          </div>
          {(kind === "run" || kind === "sprint") && (
            <Tiles
              label="Footwear"
              value={footwear}
              onChange={setFootwear}
              items={[
                { key: "zero_drop", title: "Zero-drop" },
                { key: "barefoot", title: "Barefoot" },
                { key: "cushioned", title: "Laced/cush" },
              ]}
            />
          )}
          {kind === "climb" && (
            <label className="tick">
              <input type="checkbox" checked={downClimbed} onChange={(e) => setDownClimbed(e.target.checked)} />
              Mostly down-climbed (no jump-off shock)
            </label>
          )}
          {kind === "strength" && (
            <label className="tick">
              <input type="checkbox" checked={heavyCalves} onChange={(e) => setHeavyCalves(e.target.checked)} />
              Included heavy calf loading
            </label>
          )}
          <div className="two">
            <label className="field">Worst pain (0-10)<input type="number" min={0} max={10} value={maxPain} onChange={(e) => setMaxPain(Number(e.target.value))} /></label>
            <label className="field">Site
              <select value={painSite} onChange={(e) => setPainSite(e.target.value as Activity["pain_site"])}>
                <option value="none">None</option>
                {TISSUE_SITES.map((s) => <option key={s} value={s}>{SITE_LABELS[s]}</option>)}
              </select>
            </label>
          </div>
          <label className="tick"><input type="checkbox" checked={gaitChanged} onChange={(e) => setGaitChanged(e.target.checked)} />Pain changed how I moved</label>
          <label className="field">Notes (optional)<input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Shoe feel, cues, climbing grades..." /></label>
          <button type="button" className="key go" onClick={() => void submitActivity()}>Save session</button>
        </section>
      )}

      <section className="card left">
        <h2>Separate load buckets</h2>
        <div className="ledger-grid">
          <div className="ledger">
            <strong>Single-run cap</strong>
            <span>{ledgers.singleRunCapMeters ? `${(ledgers.singleRunCapMeters / 1000).toFixed(1)} km` : "Set baseline"}</span>
            <small>1.10x of 30d longest ({(ledgers.longestRun30dMeters / 1000).toFixed(1)} km)</small>
          </div>
          <div className="ledger">
            <strong>Zero-drop / barefoot</strong>
            <span>{ledgers.barefoot7dMinutes} min / 7d</span>
            <small>30d longest: {ledgers.barefootLongest30dMinutes} min</small>
          </div>
          <div className="ledger">
            <strong>Sprints (7d)</strong>
            <span>{ledgers.sprint7dMeters} m</span>
            <small>{ledgers.impact48hGuard ? `Impact ${ledgers.hoursSinceMaxImpact}h ago (48h wait)` : "48h impact window clear"}</small>
          </div>
          <div className="ledger">
            <strong>Tendon + climbing</strong>
            <span>{ledgers.climb7dSessions} climb / {ledgers.hangboard7dSessions} hang</span>
            <small className={ledgers.calfMaintenanceDue ? "is-best" : ""}>
              {ledgers.daysSinceHeavyCalves === null ? "No heavy calves logged yet" : `Heavy calves ${ledgers.daysSinceHeavyCalves}d ago`}
            </small>
          </div>
        </div>
      </section>

      {activities.length > 0 && (
        <section className="card left">
          <h2>Recent log</h2>
          <ol className="list">
            {activities.slice(0, 8).map((a) => (
              <li key={a.id}>
                <span>{a.date.slice(5)} {a.title}</span>
                <span>{a.distance_m ? `${(a.distance_m / 1000).toFixed(1)}k` : `${a.minutes}m`}</span>
                <button type="button" aria-label={`Delete ${a.title}`} onClick={() => void removeActivity(a.id)}>x</button>
              </li>
            ))}
          </ol>
        </section>
      )}
      {msg && <p className="sub" role="status">{msg}</p>}
    </div>
  );
}
