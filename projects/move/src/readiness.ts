// Deterministic tissue-readiness state machine and separate exposure ledgers.
// Code gates always override coaching prose. Priority: stop > rehab > deload > hold > build.

export type Mode = "stop" | "rehab" | "deload" | "hold" | "build";

export type TissueSite = "achilles" | "heel" | "foot" | "shin" | "knee" | "fingers" | "elbows" | "shoulders";

export const TISSUE_SITES: readonly TissueSite[] = [
  "achilles", "heel", "foot", "shin", "knee", "fingers", "elbows", "shoulders",
] as const;

export interface MorningLog {
  date: string; // YYYY-MM-DD
  achilles: number; // 0..10 midportion stiffness/soreness
  heel: number; // 0..10 insertional heel-bone pain
  foot: number;
  shin: number;
  knee: number;
  fingers: number; // palm-side pulley / morning stiffness
  elbows: number; // inside or outside tendon stiffness
  shoulders: number;
  sleep_hours: number | null;
  bone_focal: boolean; // sharp one-fingertip tenderness on bone
  rest_night_pain: boolean;
  limp_or_pop: boolean;
  finger_pulley_sharp: boolean; // sharp focal pain at palm-side finger base (A2)
  mode?: Mode; // persisted mode on that morning (used to freeze healthy build baseline)
}

export type ActivityKind = "run" | "sprint" | "strength" | "climb" | "hangboard";
export type Footwear = "cushioned" | "zero_drop" | "barefoot" | "climbing" | "other";

export interface Activity {
  id: string;
  date: string; // YYYY-MM-DD
  at: string; // ISO datetime
  kind: ActivityKind;
  title: string;
  minutes: number;
  distance_m: number; // running or sprint meters
  footwear: Footwear;
  down_climbed: boolean; // true = controlled down-climbing (no boulder-fall shock on legs)
  heavy_calves: boolean; // counts toward tendon stiffness maintenance
  max_pain: number; // 0..10 worst pain during session
  pain_site: TissueSite | "none";
  gait_changed: boolean;
  rpe: number; // 1..10
  notes: string;
}

export interface ReadinessResult {
  mode: Mode;
  reason: string;
  basis: "proven" | "pattern" | "coaching";
  insertionalAchilles: boolean;
  pulleyStop: boolean;
  sleepCaution: boolean;
  baseline: Record<TissueSite, number>;
  morningDelta: number;
  worstSite: TissueSite | "none";
  allow: {
    sprints: boolean;
    plyos: boolean;
    zeroDropRun: boolean;
    stepHeelDrops: boolean;
    calfStretch: boolean;
    hangboard: boolean;
    progressOneVariable: boolean;
  };
}

export interface ExposureLedgers {
  longestRun30dMeters: number;
  singleRunCapMeters: number; // 1.10 x 30-day longest (PMID 40623829)
  lastRunExceededCap: boolean;
  barefoot7dMinutes: number;
  barefootLongest30dMinutes: number;
  sprint7dMeters: number;
  hoursSinceMaxImpact: number | null;
  impact48hGuard: boolean;
  daysSinceHeavyCalves: number | null;
  calfMaintenanceDue: boolean; // >14 days without heavy calf loading (PMID 22105708)
  climb7dSessions: number;
  hangboard7dSessions: number;
}

const DAY_MS = 86_400_000;

function daysBetween(olderYmd: string, newerYmd: string): number {
  return Math.round((Date.parse(`${newerYmd}T00:00:00Z`) - Date.parse(`${olderYmd}T00:00:00Z`)) / DAY_MS);
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// Baseline is the median of up to the last 14 mornings spent in `build`, frozen in every other state.
// A plain rolling average drifts up as a tendon worsens and hides a flare.
export function frozenBaseline(logs: MorningLog[]): Record<TissueSite, number> {
  const buildLogs = [...logs]
    .filter((log) => log.mode === "build")
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 14);
  const out = {} as Record<TissueSite, number>;
  for (const site of TISSUE_SITES) {
    out[site] = buildLogs.length ? median(buildLogs.map((log) => log[site])) : 0;
  }
  return out;
}

export function computeLedgers(activities: Activity[], nowIso: string): ExposureLedgers {
  const nowMs = Date.parse(nowIso);
  const today = nowIso.slice(0, 10);

  const withinDays = (a: Activity, days: number) => {
    const d = daysBetween(a.date, today);
    return d >= 0 && d <= days;
  };

  const runs30 = activities.filter((a) => (a.kind === "run" || a.kind === "sprint") && a.distance_m > 0 && withinDays(a, 30));
  const sortedRuns = [...runs30].sort((a, b) => b.at.localeCompare(a.at));
  const latestRun = sortedRuns[0];
  const priorRuns30 = latestRun ? sortedRuns.slice(1) : [];
  const longestPrior30 = priorRuns30.reduce((m, a) => Math.max(m, a.distance_m), 0);
  const longestRun30dMeters = runs30.reduce((m, a) => Math.max(m, a.distance_m), 0);
  const singleRunCapMeters = longestRun30dMeters > 0 ? Math.round(longestRun30dMeters * 1.1) : 0;
  const lastRunExceededCap = Boolean(
    latestRun && daysBetween(latestRun.date, today) <= 2 && longestPrior30 > 0 && latestRun.distance_m > longestPrior30 * 1.1,
  );

  const minimal30 = activities.filter(
    (a) => (a.kind === "run" || a.kind === "sprint") && (a.footwear === "barefoot" || a.footwear === "zero_drop") && withinDays(a, 30),
  );
  const barefoot7dMinutes = minimal30.filter((a) => withinDays(a, 7)).reduce((s, a) => s + a.minutes, 0);
  const barefootLongest30dMinutes = minimal30.reduce((m, a) => Math.max(m, a.minutes), 0);

  const sprint7dMeters = activities
    .filter((a) => a.kind === "sprint" && withinDays(a, 7))
    .reduce((s, a) => s + a.distance_m, 0);

  // Down-climbed bouldering avoids high landing shock; only sprints or jump-off climbing trigger the 48 h leg-impact guard.
  const maxImpact = activities
    .filter((a) => a.kind === "sprint" || (a.kind === "climb" && !a.down_climbed))
    .sort((a, b) => b.at.localeCompare(a.at))[0];
  const hoursSinceMaxImpact = maxImpact ? Math.max(0, Math.round((nowMs - Date.parse(maxImpact.at)) / 3_600_000)) : null;
  const impact48hGuard = hoursSinceMaxImpact !== null && hoursSinceMaxImpact < 48;

  const lastCalf = activities
    .filter((a) => a.heavy_calves)
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  const daysSinceHeavyCalves = lastCalf ? Math.max(0, daysBetween(lastCalf.date, today)) : null;
  const calfMaintenanceDue = daysSinceHeavyCalves !== null && daysSinceHeavyCalves >= 14;

  const climb7dSessions = activities.filter((a) => a.kind === "climb" && withinDays(a, 7)).length;
  const hangboard7dSessions = activities.filter((a) => a.kind === "hangboard" && withinDays(a, 7)).length;

  return {
    longestRun30dMeters,
    singleRunCapMeters,
    lastRunExceededCap,
    barefoot7dMinutes,
    barefootLongest30dMinutes,
    sprint7dMeters,
    hoursSinceMaxImpact,
    impact48hGuard,
    daysSinceHeavyCalves,
    calfMaintenanceDue,
    climb7dSessions,
    hangboard7dSessions,
  };
}

export function evaluateReadiness(
  logs: MorningLog[],
  activities: Activity[],
  nowIso: string,
): ReadinessResult {
  const today = nowIso.slice(0, 10);
  const sortedLogs = [...logs].sort((a, b) => b.date.localeCompare(a.date));
  const todayLog = sortedLogs.find((l) => l.date === today);
  const priorLogs = sortedLogs.filter((l) => l.date < today);
  const baseline = frozenBaseline(priorLogs);
  const ledgers = computeLedgers(activities, nowIso);

  const recentSleep = sortedLogs.slice(0, 2).filter((l) => l.sleep_hours !== null);
  const sleepCaution = recentSleep.length === 2 && recentSleep.every((l) => (l.sleep_hours ?? 8) < 6);

  const insertionalAchilles = Boolean(todayLog && todayLog.heel >= 2);
  const pulleyStop = Boolean(todayLog && todayLog.finger_pulley_sharp);

  let worstSite: TissueSite | "none" = "none";
  let morningDelta = 0;
  if (todayLog) {
    for (const site of TISSUE_SITES) {
      const delta = todayLog[site] - baseline[site];
      if (delta > morningDelta || (delta === morningDelta && todayLog[site] > 0 && worstSite === "none")) {
        morningDelta = Math.max(0, delta);
        if (todayLog[site] > 0) worstSite = site;
      }
    }
  }

  const makeAllow = (mode: Mode): ReadinessResult["allow"] => ({
    sprints: mode === "build" && !ledgers.impact48hGuard && !sleepCaution && !insertionalAchilles,
    plyos: mode === "build" && !insertionalAchilles && !sleepCaution,
    zeroDropRun: (mode === "build" || mode === "hold") && !insertionalAchilles,
    stepHeelDrops: !insertionalAchilles && mode !== "stop",
    calfStretch: !insertionalAchilles,
    hangboard: (mode === "build" || mode === "hold") && !pulleyStop && !sleepCaution && (todayLog ? todayLog.fingers <= 1 && todayLog.elbows <= 2 : false),
    progressOneVariable: mode === "build" && !sleepCaution,
  });

  const result = (mode: Mode, reason: string, basis: ReadinessResult["basis"]): ReadinessResult => ({
    mode,
    reason,
    basis,
    insertionalAchilles,
    pulleyStop,
    sleepCaution,
    baseline,
    morningDelta,
    worstSite,
    allow: makeAllow(mode),
  });

  // 1. STOP gates (bone, rupture/limp, night pain)
  if (todayLog?.limp_or_pop) {
    return result("stop", "Sudden pop, snap, or inability to walk normally. No running, jumping, or heavy loading; get assessed.", "coaching");
  }
  if (todayLog?.bone_focal || todayLog?.rest_night_pain) {
    return result("stop", "Fingertip bone tenderness or rest/night pain has zero loading allowance. Pause impact until assessed and pain-free in daily life for 5 straight days.", "proven");
  }

  // 2. REHAB gates (tendon pain >5/10 in recent session, or persistent symptoms >=2/10 for 14+ days, or failed morning recovery 2 of 3)
  const recentActs = activities.filter((a) => {
    const d = daysBetween(a.date, today);
    return d >= 0 && d <= 5;
  });
  const severeTendonSession = recentActs.find(
    (a) => a.max_pain > 5 && ["achilles", "heel", "elbows", "fingers", "knee"].includes(a.pain_site),
  );
  if (severeTendonSession) {
    return result("rehab", `Recent ${severeTendonSession.pain_site} pain hit ${severeTendonSession.max_pain}/10. Switch to progressive slow tendon loading and pause sprints and jumps.`, "proven");
  }

  const last14 = sortedLogs.filter((l) => daysBetween(l.date, today) >= 0 && daysBetween(l.date, today) < 14);
  const persistentTendon = (["achilles", "heel", "elbows", "fingers"] as const).find(
    (site) => last14.filter((l) => l[site] >= 2).length >= 10,
  );
  if (persistentTendon) {
    return result("rehab", `Ongoing ${persistentTendon} symptoms across most of the last 2 weeks. Use structured slow loading 3x/week and keep high-impact work paused.`, "proven");
  }

  const last3 = sortedLogs.slice(0, 3);
  const failedMornings = last3.filter((l) =>
    (["achilles", "heel", "elbows", "fingers"] as const).some((s) => l[s] - baseline[s] >= 2),
  ).length;
  if (failedMornings >= 2 && last3.length >= 2) {
    // Two straight elevated mornings triggers deload; 2 of 3 after tendon spikes or higher triggers rehab if severe.
    if (last3.some((l) => Math.max(l.achilles, l.heel, l.elbows, l.fingers) >= 4)) {
      return result("rehab", "Tendon stiffness has not settled back to your healthy baseline across recent mornings. Shift to progressive slow loading.", "proven");
    }
    return result("deload", "Morning stiffness stayed 2+ points above your healthy baseline for 2 days. Cut run volume 40%, pause sprints and jumps, and halve lifting sets at the same weight.", "coaching");
  }

  // 3. DELOAD gates (gait changed by pain, or diffuse foot/shin pain)
  if (recentActs.some((a) => a.gait_changed)) {
    return result("deload", "Pain changed how you moved in a recent session. Cut run volume 40%, pause sprints and zero-drop running, and keep strength light until mornings settle.", "coaching");
  }
  if (todayLog && (todayLog.foot >= 2 || todayLog.shin >= 2)) {
    return result("deload", "Diffuse foot or shin soreness needs zero impact until it is 0/10. Keep upper-body strength and gentle mobility only.", "coaching");
  }
  if (pulleyStop) {
    return result("deload", "Sharp palm-side finger base pain suggests A2 pulley irritation. Stop crimping and hangboarding immediately; easy lower-body work is fine if legs feel good.", "proven");
  }

  // 4. HOLD gates (missing morning data, mild morning bump, recent 4-5/10 tendon pain, single-run spike, or 2 nights <6h sleep)
  if (!todayLog) {
    return result("hold", "Log your 15-second morning check-in first. Missing morning data defaults to Hold, never Build.", "coaching");
  }
  if (morningDelta >= 1) {
    return result("hold", `Morning ${worstSite} score is +${morningDelta} above your healthy baseline. Repeat last week without adding distance, speed, or load.`, "pattern");
  }
  if (recentActs.some((a) => a.max_pain >= 4 && a.max_pain <= 5)) {
    return result("hold", "Recent tendon pain reached 4 to 5/10 and settled by morning. Hold steady for two clean sessions before progressing.", "proven");
  }
  if (ledgers.lastRunExceededCap) {
    return result("hold", "Your last run exceeded +10% above your 30-day longest run. Hold volume steady while tissues absorb the jump.", "pattern");
  }
  if (sleepCaution) {
    return result("hold", "Two straight nights under 6 hours of sleep. Keep training easy and save max sprints and heavy hangboarding for a rested day.", "pattern");
  }

  // 5. BUILD
  if (insertionalAchilles) {
    return result("hold", "Heel-bone Achilles tenderness activates the low-compression branch: flat-floor calf raises only, no calf stretching, and pause zero-drop running.", "proven");
  }
  return result("build", "Morning tissues are at your healthy baseline. Progress at most one variable today (distance, speed, barefoot minutes, or load).", "coaching");
}
