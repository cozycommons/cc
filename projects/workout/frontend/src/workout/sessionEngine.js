// Deprecated local session builder engine (SB-01/02/03/04).
// New workout generation should use /workout/exercises/ranked and assemble/filter
// sessions client-side in SessionBuilder.jsx.

import {
  getMuscleRecency,
  getPatternRecency,
  getWeeklyMuscleSets,
  getExerciseOverrides,
  getSessions,
  getWorkoutProfileSettings,
} from './store';

// ── Budget mappings ─────────────────────────────────────────────
const TIME_BUDGET = { low: 30, medium: 45, high: 60 };
export const DEFAULT_WORKING_TIME_PER_SET_SECONDS = 90;
const PUSH_PATTERNS = new Set(['horizontal_push', 'vertical_push', 'isolation_push', 'lateral_raise']);
const PULL_PATTERNS = new Set(['horizontal_pull', 'vertical_pull', 'isolation_pull']);

const WEEKLY_SET_TARGETS = {
  chest: 10,
  lats: 10,
  'mid back': 8,
  'front delt': 8,
  'lateral delt': 6,
  'rear delt': 6,
  triceps: 8,
  biceps: 8,
  quads: 6,
  hamstrings: 6,
  glutes: 5,
  core: 5,
  calves: 5,
};

function plannedSets(exercise) {
  const overrides = getExerciseOverrides()[exercise.id] || {};
  return overrides.defaultSets || exercise.defaultSets;
}

function exerciseEnabled(exercise) {
  const overrides = getExerciseOverrides()[exercise.id] || {};
  return overrides.isEnabled !== false;
}

function resolveProfileSettings() {
  const profileSettings = getWorkoutProfileSettings();
  const workingTimePerSetSeconds = Number(profileSettings?.workingTimePerSetSeconds)
    || DEFAULT_WORKING_TIME_PER_SET_SECONDS;
  return {
    workingTimePerSetSeconds,
  };
}

function toLoggedWeight(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function rememberLoggedWeight(weightByExercise, exerciseId, value) {
  if (!exerciseId) return;
  const parsedWeight = toLoggedWeight(value);
  if (parsedWeight === null) return;
  weightByExercise.set(exerciseId, parsedWeight);
}

function toSessionTimestamp(session, fallbackIndex) {
  for (const key of ['finishedAt', 'startTime', 'date', 'savedAt']) {
    const raw = session?.[key];
    if (!raw) continue;
    const timestamp = new Date(raw).getTime();
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return fallbackIndex;
}

function latestLoggedWeightByExercise(sessions) {
  const byExercise = new Map();
  const sortedSessions = sessions
    .map((session, index) => ({
      session,
      index,
      timestamp: toSessionTimestamp(session, index),
    }))
    .sort((a, b) => a.timestamp - b.timestamp || a.index - b.index);

  for (const { session } of sortedSessions) {
    const completedSets = Array.isArray(session.completed_sets)
      ? session.completed_sets
      : Array.isArray(session.completedSets)
        ? session.completedSets
        : [];
    for (const entry of completedSets) {
      rememberLoggedWeight(
        byExercise,
        entry.exercise_id || entry.exerciseId,
        entry.weight ?? entry.actualWeight ?? entry.target_weight ?? entry.targetWeight,
      );
    }

    if (session.setLogs && typeof session.setLogs === 'object') {
      for (const [exerciseId, entries] of Object.entries(session.setLogs)) {
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          if (entry?.completed === false) continue;
          rememberLoggedWeight(
            byExercise,
            exerciseId,
            entry.actualWeight ?? entry.weight ?? entry.targetWeight ?? entry.target_weight,
          );
        }
      }
    }

    for (const block of Array.isArray(session.exercises) ? session.exercises : []) {
      rememberLoggedWeight(
        byExercise,
        block.exerciseId || block.exercise_id || block.id,
        block.actualWeight ?? block.weight ?? block.targetWeight ?? block.target_weight,
      );
    }

    for (const grouped of Array.isArray(session.blocks) ? session.blocks : []) {
      const groupedExercises = Array.isArray(grouped.exercises) ? grouped.exercises : [];
      for (const block of groupedExercises) {
        rememberLoggedWeight(
          byExercise,
          block.exerciseId || block.exercise_id || block.id,
          block.actualWeight ?? block.weight ?? block.targetWeight ?? block.target_weight,
        );
      }
    }
  }

  return byExercise;
}

// Approximate time per set (seconds) = rest + configurable working time
function timePerSet(exercise, workingTimePerSetSeconds) {
  return (exercise.restSeconds || 90) + workingTimePerSetSeconds;
}

// Total time for an exercise block (seconds)
function blockTime(exercise, workingTimePerSetSeconds) {
  return plannedSets(exercise) * timePerSet(exercise, workingTimePerSetSeconds);
}

function isPushPattern(pattern) {
  return PUSH_PATTERNS.has(pattern);
}

function isPullPattern(pattern) {
  return PULL_PATTERNS.has(pattern);
}

function isPushOrPull(pattern) {
  return isPushPattern(pattern) || isPullPattern(pattern);
}

function hasSupersetPartner(exercise, candidateIds) {
  return (exercise.antagonistPairs || []).some((id) => candidateIds.has(id));
}

function buildExerciseMap(exercises) {
  return Object.fromEntries((exercises || []).map((exercise) => [exercise.id, exercise]));
}

// ── Session assembly ────────────────────────────────────────────

/**
 * Generate a session given user inputs.
 * @param {{ timeBudget: 'low'|'medium'|'high' }} opts
 * @returns {{ blocks: Array, totalTime: number, timeBudgetMinutes: number }}
 */
export function generateSession(
  { timeBudget = 'low' } = {},
  exercises = [],
) {
  const profileSettings = resolveProfileSettings();
  const budgetSeconds = TIME_BUDGET[timeBudget] * 60;
  const sessions = getSessions();
  const latestWeightByExercise = latestLoggedWeightByExercise(sessions);
  const exerciseLibrary = Array.isArray(exercises) ? exercises : [];
  const exerciseMap = buildExerciseMap(exerciseLibrary);

  const filteredCandidates = exerciseLibrary.filter((ex) => exerciseEnabled(ex));

  const recency = getMuscleRecency();
  const patternRecency = getPatternRecency();
  const weeklyMuscleSets = getWeeklyMuscleSets();
  const now = Date.now();
  const candidateIds = new Set(filteredCandidates.map((ex) => ex.id));

  const orderedCandidates = filteredCandidates
    .map((exercise) => {
      const primaryMuscles = exercise.primaryMuscles || [];
      const secondaryMuscles = exercise.secondaryMuscles || [];

      // 1. Weekly coverage ratio (primary muscles only) - lower is better
      //    This is the dominant sort factor. Single-target exercises get normalized.
      let weeklyScore = 0;
      for (const muscle of primaryMuscles) {
        const target = WEEKLY_SET_TARGETS[muscle] || 10;
        const logged = weeklyMuscleSets[muscle] || 0;
        weeklyScore += (logged / target) || 0;
      }
      weeklyScore = weeklyScore / Math.max(1, primaryMuscles.length);

      // 2. Recovery penalty: if any primary muscle is NOT past recovery, penalize
      let recoveryPenalty = 0;
      for (const muscle of primaryMuscles) {
        if (!recency[muscle]) continue;
        const hoursSince = (now - new Date(recency[muscle]).getTime()) / (1000 * 60 * 60);
        if (hoursSince < exercise.recoveryHours) {
          recoveryPenalty += 1;
        }
      }

      // 3. Pattern recency penalty: patterns trained in last 48h
      const patternHours = patternRecency[exercise.movementPattern]
        ? (now - new Date(patternRecency[exercise.movementPattern]).getTime()) / (1000 * 60 * 60)
        : 9999;
      const patternPenalty = patternHours < 48 ? 1 : 0;

      // 4. Exercise-level recency: exact primary muscles used in last 48h
      let exerciseRecencyPenalty = 0;
      for (const muscle of primaryMuscles) {
        if (!recency[muscle]) continue;
        const hoursSince = (now - new Date(recency[muscle]).getTime()) / (1000 * 60 * 60);
        if (hoursSince < 48) {
          exerciseRecencyPenalty += 1;
        }
      }

      return {
        exercise,
        weeklyScore,
        recoveryPenalty,
        patternPenalty,
        exerciseRecencyPenalty,
        isPushOrPull: isPushOrPull(exercise.movementPattern),
        hasSupersetPartner: hasSupersetPartner(exercise, candidateIds),
      };
    })
    .sort((a, b) =>
      a.weeklyScore - b.weeklyScore ||
      a.recoveryPenalty - b.recoveryPenalty ||
      a.patternPenalty - b.patternPenalty ||
      a.exerciseRecencyPenalty - b.exerciseRecencyPenalty ||
      Number(b.isPushOrPull) - Number(a.isPushOrPull) ||
      Number(b.hasSupersetPartner) - Number(a.hasSupersetPartner) ||
      a.exercise.name.localeCompare(b.exercise.name),
    )
    .map((item) => item.exercise);

    const blocks = [];
    const selectedIds = new Set();
    let totalTime = 0;

    function tryAdd(exercise) {
      if (selectedIds.has(exercise.id)) return false;
      const exerciseTime = blockTime(exercise, profileSettings.workingTimePerSetSeconds);
      if (totalTime + exerciseTime > budgetSeconds) return false;
      blocks.push(makeBlock(exercise, latestWeightByExercise));
      selectedIds.add(exercise.id);
      totalTime += exerciseTime;
      return true;
    }

  // Force at least one push and one pull if they exist and are not recovery-blocked,
  // but only after the sort has already placed the best ones first.
  const bestPush = orderedCandidates.find(
    (ex) => isPushPattern(ex.movementPattern) && !ex.primaryMuscles?.some(
      (m) => {
        if (!recency[m]) return false;
        const hoursSince = (now - new Date(recency[m]).getTime()) / (1000 * 60 * 60);
        return hoursSince < ex.recoveryHours;
      }
    )
  );
  const bestPull = orderedCandidates.find(
    (ex) => isPullPattern(ex.movementPattern) && !ex.primaryMuscles?.some(
      (m) => {
        if (!recency[m]) return false;
        const hoursSince = (now - new Date(recency[m]).getTime()) / (1000 * 60 * 60);
        return hoursSince < ex.recoveryHours;
      }
    )
  );
  if (bestPush) tryAdd(bestPush);
  if (bestPull) tryAdd(bestPull);

  for (const exercise of orderedCandidates) {
    tryAdd(exercise);
  }

    // Safety valve: include at least two exercises when budgets allow.
    if (blocks.length < 2) {
      for (const exercise of [...orderedCandidates].sort((a, b) => blockTime(a, profileSettings.workingTimePerSetSeconds) - blockTime(b, profileSettings.workingTimePerSetSeconds))) {
        if (blocks.length >= 2) break;
        tryAdd(exercise);
      }
    }

    // Try to pair into antagonist supersets
    const paired = pairSupersets(blocks, exerciseMap);

    return {
      blocks: paired,
      totalTime: Math.round(totalTime / 60),
      timeBudgetMinutes: TIME_BUDGET[timeBudget],
    };
  }

function makeBlock(exercise, latestWeightByExercise = new Map()) {
  const overrides = getExerciseOverrides()[exercise.id] || {};
  const sets = plannedSets(exercise);
  const lastLoggedWeight = latestWeightByExercise.get(exercise.id);
  return {
    exerciseId: exercise.id,
    name: exercise.name,
    targetSets: sets,
    targetReps: overrides.repRange || exercise.repRange,
    targetWeight: lastLoggedWeight ?? overrides.seedWeight ?? exercise.seedWeight,
    restSeconds: overrides.restSeconds || exercise.restSeconds,
    formCue: exercise.formCue,
    primaryMuscles: exercise.primaryMuscles,
    secondaryMuscles: exercise.secondaryMuscles,
    movementPattern: exercise.movementPattern,
    notes: exercise.notes || '',
    supersetPairId: null,
  };
}

// ── Superset pairing ────────────────────────────────────────────

function pairSupersets(blocks, exerciseMap) {
  const paired = [];
  const used = new Set();

  for (let i = 0; i < blocks.length; i++) {
    if (used.has(i)) continue;
    const a = blocks[i];
    const exA = exerciseMap[a.exerciseId];

    // Try to find an antagonist pair
    let bestJ = -1;
    for (let j = i + 1; j < blocks.length; j++) {
      if (used.has(j)) continue;
      const b = blocks[j];
      if (exA?.antagonistPairs?.includes(b.exerciseId)) {
        bestJ = j;
        break;
      }
    }

    if (bestJ >= 0) {
      const groupId = crypto.randomUUID();
      a.supersetPairId = groupId;
      blocks[bestJ].supersetPairId = groupId;
      paired.push(a, blocks[bestJ]);
      used.add(i);
      used.add(bestJ);
    } else {
      paired.push(a);
      used.add(i);
    }
  }
  return paired;
}

// ── Swap alternatives (SB-02) ───────────────────────────────────

/**
 * Get ranked swap alternatives for a given exercise in a session.
 * @param {string} exerciseId
 * @returns {Array}
 */
export function getSwapAlternatives(
  exerciseId,
  exercises = [],
) {
  const exerciseLibrary = Array.isArray(exercises) ? exercises : [];
  const exerciseMap = buildExerciseMap(exerciseLibrary);
  const current = exerciseMap[exerciseId];
  if (!current) return [];

  // Same movement pattern, excluding current
  const alts = exerciseLibrary.filter((ex) => {
    if (ex.id === exerciseId) return false;
    if (!exerciseEnabled(ex)) return false;
    if (ex.movementPattern !== current.movementPattern) return false;
    return true;
  });

  // Rank: prefer substitutes listed, then less recently used
  const sessions = getSessions();
  const recentExIds = new Set();
  for (const s of sessions.slice(-3)) {
    for (const b of s.exercises || []) {
      if (b.exerciseId) recentExIds.add(b.exerciseId);
    }
  }

  return alts
    .map((ex) => ({
      ...ex,
      _score:
        ((current.substitutes || []).includes(ex.id) ? 50 : 0) +
        (recentExIds.has(ex.id) ? -30 : 0),
    }))
    .sort((a, b) => b._score - a._score);
}
