// Pair only exercises that can share a physical area; unknown stations stay separate.
export function supersetStation(exercise = {}) {
  const explicit = exercise.supersetStation ?? exercise.superset_station;
  if (explicit !== undefined && explicit !== null) {
    const station = String(explicit).trim().toLowerCase();
    return station && station !== 'none' ? station : null;
  }
  const equipment = String(exercise.equipment || '').trim().toLowerCase();
  if (['cable', 'cables'].includes(equipment)) return 'cable_area';
  if (['dumbbell', 'dumbbells'].includes(equipment)) return 'dumbbell_area';
  return null;
}

export function sameSupersetStation(a, b) {
  const station = supersetStation(a);
  return station !== null && station === supersetStation(b);
}

export const SESSION_SOURCE = Object.freeze({
  GENERATED: 'generated',
  CUSTOM: 'custom',
  RESTORED: 'restored',
});

export const GROUP_KIND = Object.freeze({
  SINGLE: 'single',
  SUPERSET: 'superset',
});

export const TARGET_TIME_MODE = Object.freeze({
  LEGACY_SUM: 'legacy_sum',
  RUNTIME_SUPERSET: 'runtime_superset',
});

export const DEFAULT_WORKING_SET_SECONDS = 90;
export const DEFAULT_REST_SECONDS = 90;
export const DEFAULT_INTER_EXERCISE_REST_SECONDS = 30;
export const DEFAULT_TARGET_SETS = 3;
export const DEFAULT_TARGET_REPS = 0;
export const DEFAULT_TARGET_WEIGHT = 0;
export const DEFAULT_WEIGHT_UNIT = 'lb';
export const TIME_BUDGET_MINUTES = Object.freeze({ low: 30, medium: 45, high: 60 });

function fallbackId(prefix) {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function toPositiveInt(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.round(parsed);
}

function toNonNegativeNumber(value, fallback = 0) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function toNullableString(value) {
  if (value === null || value === undefined || value === '') return null;
  return String(value);
}

function toStringArray(value) {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

function toNumberArray(value) {
  return Array.isArray(value)
    ? value.map((item) => Number(item)).filter((item) => Number.isFinite(item))
    : [];
}

function slugify(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function normalizeTargetReps(value, fallback = DEFAULT_TARGET_REPS) {
  if (Array.isArray(value)) {
    const parsed = value.map((item) => Number(item)).filter((item) => Number.isFinite(item));
    return parsed.length ? parsed : fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// targetReps can be a single number or a [min, max] range. Rendering a range
// directly as a JSX child (or coercing it with Number()) silently mangles it
// ("610" or NaN) — always go through these helpers instead.
export function formatTargetReps(targetReps) {
  if (Array.isArray(targetReps)) {
    const [min, max] = targetReps;
    if (Number.isFinite(min) && Number.isFinite(max) && min !== max) return `${min}–${max}`;
    return String(Number.isFinite(max) ? max : min ?? '');
  }
  return String(targetReps ?? '');
}

// Default "actual reps" for a fresh set entry: the top of the range, so a
// clean rep still requires the lifter to confirm rather than pre-filling a
// value that isn't a real number of reps performed.
function defaultActualReps(targetReps) {
  if (Array.isArray(targetReps)) {
    const max = targetReps[targetReps.length - 1];
    return Number.isFinite(max) ? max : (targetReps[0] ?? DEFAULT_TARGET_REPS);
  }
  return targetReps;
}

export function normalizeRankedExercise(exercise = {}) {
  const targetSets = toPositiveInt(
    exercise.targetSets ?? exercise.target_sets ?? exercise.planned_sets,
    DEFAULT_TARGET_SETS,
  );
  const workingSetSeconds = toPositiveInt(
    exercise.workingSetSeconds ?? exercise.workingSetTimeSeconds ?? exercise.working_set_time_seconds,
    DEFAULT_WORKING_SET_SECONDS,
  );
  const restSeconds = toPositiveInt(
    exercise.restSeconds ?? exercise.rest_time_seconds,
    DEFAULT_REST_SECONDS,
  );

  return {
    id: String(exercise.id || exercise.exerciseId || ''),
    name: String(exercise.name || ''),
    ordering: Number(exercise.ordering) || 2,
    equipment: String(exercise.equipment || ''),
    supersetStation: supersetStation(exercise) ?? 'none',
    movementPattern: slugify(exercise.movementPattern ?? exercise.pattern),
    movementPatternLabel: String(exercise.movementPatternLabel ?? exercise.pattern ?? ''),
    primaryMuscles: Array.isArray(exercise.primaryMuscles)
      ? toStringArray(exercise.primaryMuscles)
      : toStringArray(exercise.primary).map(slugify).filter(Boolean),
    secondaryMuscles: Array.isArray(exercise.secondaryMuscles)
      ? toStringArray(exercise.secondaryMuscles)
      : toStringArray(exercise.secondary).map(slugify).filter(Boolean),
    supersetWith: Array.isArray(exercise.supersetWith)
      ? toStringArray(exercise.supersetWith)
      : toStringArray(exercise.superset_with),
    substitutes: toStringArray(exercise.substitutes),
    substituteGroupId: String(
      exercise.substituteGroupId ?? exercise.substitute_group_id ?? exercise.id ?? '',
    ),
    targetSets,
    targetReps: normalizeTargetReps(exercise.targetReps ?? exercise.target_reps),
    targetWeight: toNonNegativeNumber(
      exercise.targetWeight ?? exercise.target_weight,
      DEFAULT_TARGET_WEIGHT,
    ),
    weightUnit: String(exercise.weightUnit ?? exercise.weight_unit ?? DEFAULT_WEIGHT_UNIT),
    workingSetSeconds,
    workingSetTimeSeconds: workingSetSeconds,
    restSeconds,
    estimatedSeconds: toPositiveInt(
      exercise.estimatedSeconds ?? exercise.total_time_seconds,
      targetSets * (workingSetSeconds + restSeconds),
    ),
    rank: Number(exercise.rank) || 9999,
    reason: String(exercise.reason || ''),
    // Per-set reps/weight from the last time this exercise was performed, in
    // set order — lets buildSetEntries prefill each set individually instead
    // of broadcasting a single scalar (e.g. the last set's reps) to all sets.
    seededReps: toNumberArray(exercise.seededReps ?? exercise.seeded_reps),
    seededWeights: toNumberArray(exercise.seededWeights ?? exercise.seeded_weights),
    notes: String(exercise.notes ?? ''),
  };
}

export function createCanonicalExercise(exercise = {}, options = {}) {
  const rawTargetSets = exercise.targetSets ?? exercise.target_sets ?? exercise.sets;
  const targetSets = rawTargetSets !== '' && Number(rawTargetSets) === 0
    ? 0
    : toPositiveInt(rawTargetSets, DEFAULT_TARGET_SETS);
  const workingSetSeconds = toPositiveInt(
    exercise.workingSetSeconds ?? exercise.workingSetTimeSeconds ?? exercise.working_set_time_seconds,
    options.defaultWorkingSetSeconds ?? DEFAULT_WORKING_SET_SECONDS,
  );
  const restSeconds = toPositiveInt(
    exercise.restSeconds ?? exercise.rest_time_seconds,
    options.defaultRestSeconds ?? DEFAULT_REST_SECONDS,
  );
  const id = String(exercise.id ?? exercise.exerciseId ?? exercise.exercise_id ?? '');

  return {
    id,
    name: String(exercise.name || ''),
    targetSets,
    targetReps: normalizeTargetReps(exercise.targetReps ?? exercise.target_reps),
    targetWeight: toNonNegativeNumber(
      exercise.targetWeight ?? exercise.target_weight,
      DEFAULT_TARGET_WEIGHT,
    ),
    weightUnit: String(exercise.weightUnit ?? exercise.weight_unit ?? DEFAULT_WEIGHT_UNIT),
    workingSetSeconds,
    restSeconds,
    seededReps: toNumberArray(exercise.seededReps ?? exercise.seeded_reps),
    seededWeights: toNumberArray(exercise.seededWeights ?? exercise.seeded_weights),
    formCue: String(exercise.formCue ?? exercise.form_cue ?? ''),
    notes: String(exercise.notes ?? ''),
    primaryMuscles: toStringArray(exercise.primaryMuscles ?? exercise.primary_muscles),
    secondaryMuscles: toStringArray(exercise.secondaryMuscles ?? exercise.secondary_muscles),
    movementPattern: exercise.movementPattern ?? exercise.movement_pattern ?? null,
    substituteGroupId: toNullableString(exercise.substituteGroupId ?? exercise.substitute_group_id),
    sourceMeta: {
      ...(exercise.sourceMeta && typeof exercise.sourceMeta === 'object' ? exercise.sourceMeta : {}),
      ...(exercise.reason ? { reason: String(exercise.reason) } : {}),
      ...(exercise.rank !== undefined ? { rank: Number(exercise.rank) || 9999 } : {}),
      ...(exercise.backendBlockIndex !== undefined ? { backendBlockIndex: exercise.backendBlockIndex } : {}),
      ...(exercise.estimatedSeconds !== undefined ? { estimatedSeconds: Number(exercise.estimatedSeconds) || 0 } : {}),
      ...(exercise.supersetPairId ? { supersetPairId: String(exercise.supersetPairId) } : {}),
    },
  };
}

export function createCanonicalGroup(group = {}, options = {}) {
  const rawExercises = Array.isArray(group.exercises) ? group.exercises : [];
  const exercises = rawExercises
    .map((exercise) => createCanonicalExercise(exercise, options))
    .filter((exercise) => exercise.id && exercise.name);
  const kind = group.kind || (exercises.length >= 2 ? GROUP_KIND.SUPERSET : GROUP_KIND.SINGLE);
  const id = group.id || options.generateId?.('group') || fallbackId('group');

  return {
    id: String(id),
    kind: kind === GROUP_KIND.SUPERSET && exercises.length >= 2
      ? GROUP_KIND.SUPERSET
      : GROUP_KIND.SINGLE,
    exercises: exercises.slice(0, 2),
  };
}

export function createCanonicalSession(session = {}, options = {}) {
  const rawGroups = Array.isArray(session.groups) ? session.groups : [];
  const groups = rawGroups
    .map((group) => createCanonicalGroup(group, options))
    .filter((group) => group.exercises.length > 0);
  const id = session.id || options.generateId?.('session') || fallbackId('session');

  return {
    id: String(id),
    title: String(session.title || session.name || 'Workout Session'),
    source: session.source || SESSION_SOURCE.CUSTOM,
    timeBudget: session.timeBudget || 'medium',
    groups,
    ...(session.tomorrow ? { tomorrow: session.tomorrow } : {}),
    ...(session.startTime ? { startTime: session.startTime } : {}),
  };
}

export function createCustomSessionFromExercises(exercises = [], options = {}) {
  const generateId = options.generateId || ((prefix) => fallbackId(prefix));
  const groups = (Array.isArray(exercises) ? exercises : []).map((exercise) => ({
    id: generateId('group'),
    kind: GROUP_KIND.SINGLE,
    exercises: [exercise],
  }));

  return createCanonicalSession(
    {
      id: options.id,
      title: options.title || 'Custom Workout',
      source: SESSION_SOURCE.CUSTOM,
      timeBudget: options.timeBudget || 'medium',
      groups,
      tomorrow: options.tomorrow,
      startTime: options.startTime,
    },
    { ...options, generateId },
  );
}

export function addExerciseAsGroup(session = {}, exercise = {}, options = {}) {
  const generateId = options.generateId || ((prefix) => fallbackId(prefix));
  const canonicalExercise = createCanonicalExercise(exercise, options);
  if (!canonicalExercise.id || !canonicalExercise.name) {
    return createCanonicalSession(session, { ...options, generateId });
  }

  return createCanonicalSession(
    {
      ...session,
      groups: [
        ...(Array.isArray(session.groups) ? session.groups : []),
        {
          id: options.groupId || generateId('group'),
          kind: GROUP_KIND.SINGLE,
          exercises: [canonicalExercise],
        },
      ],
    },
    { ...options, generateId },
  );
}

export function previewBlockFromRankedExercise(exercise, index = 0, supersetPairId = null) {
  const normalized = normalizeRankedExercise(exercise);
  return {
    exerciseId: normalized.id,
    name: normalized.name,
    targetSets: normalized.targetSets,
    targetReps: normalized.targetReps,
    targetWeight: normalized.targetWeight,
    seededReps: normalized.seededReps,
    seededWeights: normalized.seededWeights,
    weightUnit: normalized.weightUnit,
    workingSetTimeSeconds: normalized.workingSetSeconds,
    workingSetSeconds: normalized.workingSetSeconds,
    restSeconds: normalized.restSeconds,
    formCue: '',
    primaryMuscles: normalized.primaryMuscles,
    secondaryMuscles: normalized.secondaryMuscles,
    movementPattern: normalized.movementPattern,
    notes: normalized.notes,
    supersetPairId,
    backendBlockIndex: index,
    substituteGroupId: normalized.substituteGroupId,
    estimatedSeconds: normalized.estimatedSeconds,
    sourceMeta: {
      rank: normalized.rank,
      reason: normalized.reason,
      ordering: normalized.ordering,
    },
  };
}

export function buildGeneratedPreviewSessionFromRankedExercises(
  rankedExercises,
  timeBudget = 'medium',
  options = {},
) {
  const budgetMinutes = TIME_BUDGET_MINUTES[timeBudget] || TIME_BUDGET_MINUTES.medium;
  const budgetSeconds = budgetMinutes * 60;
  const normalizedExercises = (Array.isArray(rankedExercises) ? rankedExercises : [])
    .map(normalizeRankedExercise)
    .filter((exercise) => exercise.id && exercise.name);
  const rankedForSelection = [...normalizedExercises].sort((a, b) => (
    a.rank - b.rank ||
    a.name.localeCompare(b.name)
  ));
  const selected = [];
  const selectedIds = new Set();
  let usedSeconds = 0;
  for (const exercise of rankedForSelection) {
    if (selectedIds.has(exercise.id)) continue;
    if (usedSeconds + exercise.estimatedSeconds > budgetSeconds) continue;
    selected.push(exercise);
    selectedIds.add(exercise.id);
    usedSeconds += exercise.estimatedSeconds;
  }

  if (selected.length < 2) {
    for (const exercise of [...rankedForSelection].sort((a, b) => (
      a.estimatedSeconds - b.estimatedSeconds ||
      a.rank - b.rank
    ))) {
      if (selected.length >= 2) break;
      if (selectedIds.has(exercise.id)) continue;
      if (usedSeconds + exercise.estimatedSeconds > budgetSeconds) continue;
      selected.push(exercise);
      selectedIds.add(exercise.id);
      usedSeconds += exercise.estimatedSeconds;
    }
  }

  const orderedSelected = [...selected].sort((a, b) => (
    a.ordering - b.ordering ||
    a.rank - b.rank ||
    a.name.localeCompare(b.name)
  ));
  const selectedById = new Map(orderedSelected.map((exercise) => [exercise.id, exercise]));
  const pairedIds = new Set();
  const blocks = [];
  let supersetCounter = 0;
  orderedSelected.forEach((exercise) => {
    if (pairedIds.has(exercise.id)) return;
    const partner = exercise.supersetWith
      .map((id) => selectedById.get(id))
      .find((candidate) => (
        candidate &&
        candidate.id !== exercise.id &&
        candidate.ordering === exercise.ordering &&
        sameSupersetStation(exercise, candidate) &&
        !pairedIds.has(candidate.id)
      ));
    if (partner) {
      const pairId = `ss-${supersetCounter++}`;
      pairedIds.add(exercise.id);
      pairedIds.add(partner.id);
      blocks.push(previewBlockFromRankedExercise(exercise, blocks.length, pairId));
      blocks.push(previewBlockFromRankedExercise(partner, blocks.length, pairId));
      return;
    }
    pairedIds.add(exercise.id);
    blocks.push(previewBlockFromRankedExercise(exercise, blocks.length));
  });

  return {
    blocks,
    totalTime: Math.round(usedSeconds / 60),
    timeBudgetMinutes: budgetMinutes,
    sessionId: options.generateId?.('session') || fallbackId('ranked-session'),
    timeBudget,
  };
}

export function canonicalSessionFromGeneratedPreview(previewSession = {}, options = {}) {
  const groupsByKey = new Map();
  let singleIndex = 0;

  for (const block of previewSession.blocks || []) {
    const exerciseId = block.exerciseId ?? block.id;
    const key = block.supersetPairId || `single-${exerciseId}-${singleIndex++}`;
    if (!groupsByKey.has(key)) {
      groupsByKey.set(key, {
        id: key,
        kind: block.supersetPairId ? GROUP_KIND.SUPERSET : GROUP_KIND.SINGLE,
        exercises: [],
      });
    }
    groupsByKey.get(key).exercises.push({
      ...block,
      id: exerciseId,
      workingSetSeconds: block.workingSetSeconds ?? block.workingSetTimeSeconds,
    });
  }

  return createCanonicalSession(
    {
      id: previewSession.id || previewSession.sessionId,
      title: previewSession.title || 'Generated Workout',
      source: SESSION_SOURCE.GENERATED,
      timeBudget: previewSession.timeBudget,
      groups: Array.from(groupsByKey.values()),
      tomorrow: previewSession.tomorrow,
      startTime: previewSession.startTime,
    },
    options,
  );
}

export function canonicalSessionFromRankedExercises(rankedExercises, timeBudget = 'medium', options = {}) {
  return canonicalSessionFromGeneratedPreview(
    buildGeneratedPreviewSessionFromRankedExercises(rankedExercises, timeBudget, options),
    options,
  );
}

export function canonicalSessionFromLegacyBlocks(legacySession = {}, options = {}) {
  const blocks = Array.isArray(legacySession.blocks)
    ? legacySession.blocks
    : Array.isArray(legacySession.resumeProgress?.blocks)
      ? legacySession.resumeProgress.blocks
      : [];
  return createCanonicalSession(
    {
      id: legacySession.id,
      title: legacySession.title || legacySession.name || 'Workout Session',
      source: legacySession.source || SESSION_SOURCE.RESTORED,
      timeBudget: legacySession.timeBudget,
      tomorrow: legacySession.tomorrow,
      startTime: legacySession.startTime,
      groups: blocks.map((block, index) => ({
        id: block.id || `block-${index + 1}`,
        kind: (block.exercises || []).length >= 2 ? GROUP_KIND.SUPERSET : GROUP_KIND.SINGLE,
        exercises: block.exercises || [],
      })),
    },
    options,
  );
}

export function legacyBlocksFromCanonicalSession(session = {}) {
  return (session.groups || []).map((group, index) => ({
    id: group.id || `block-${index + 1}`,
    label: group.kind === GROUP_KIND.SUPERSET
      ? `Superset ${String.fromCharCode(65 + index)}`
      : `Exercise ${index + 1}`,
    exercises: (group.exercises || []).slice(0, 2).map((exercise) => ({
      id: exercise.id,
      name: exercise.name,
      formCue: exercise.formCue || '',
      notes: exercise.notes || '',
      restSeconds: exercise.restSeconds,
      transitionHint: `Move to ${group.exercises.find((item) => item.id !== exercise.id)?.name || 'next exercise'}`,
      targetSets: exercise.targetSets,
      targetReps: Array.isArray(exercise.targetReps) ? exercise.targetReps[1] : exercise.targetReps,
      targetWeight: exercise.targetWeight ?? 0,
      weightUnit: exercise.weightUnit || DEFAULT_WEIGHT_UNIT,
      workingSetSeconds: exercise.workingSetSeconds,
      primaryMuscles: exercise.primaryMuscles || [],
      secondaryMuscles: exercise.secondaryMuscles || [],
      movementPattern: exercise.movementPattern || null,
      substituteGroupId: exercise.substituteGroupId || null,
      sourceMeta: exercise.sourceMeta || {},
    })),
  }));
}

export function legacyActiveSessionFromCanonicalSession(session = {}, options = {}) {
  const id = session.id || options.generateId?.('session') || fallbackId('session');
  const blocks = legacyBlocksFromCanonicalSession(session);
  return blocks.length
    ? {
        id,
        blocks,
        timeBudget: session.timeBudget || 'medium',
        tomorrow: session.tomorrow || 'rest',
        title: session.title || 'Workout Session',
      }
    : null;
}

export function buildSetEntries(exercise = {}, options = {}) {
  const generateId = options.generateId || ((prefix) => fallbackId(prefix));
  const seededReps = Array.isArray(exercise.seededReps) ? exercise.seededReps : [];
  const seededWeights = Array.isArray(exercise.seededWeights) ? exercise.seededWeights : [];
  return Array.from({ length: toPositiveInt(exercise.targetSets, 0) }, (_, index) => {
    const targetReps = seededReps[index] ?? exercise.targetReps;
    const targetWeight = seededWeights[index] ?? exercise.targetWeight;
    return {
      id: generateId('set'),
      setNumber: index + 1,
      targetReps,
      targetWeight,
      actualReps: defaultActualReps(targetReps),
      actualWeight: targetWeight,
      completed: false,
    };
  });
}

export function createSetEntry(exercise = {}, options = {}) {
  const generateId = options.generateId || ((prefix) => fallbackId(prefix));
  const setNumber = toPositiveInt(options.setNumber, 1);
  return {
    id: options.id || generateId('set'),
    setNumber,
    targetReps: options.targetReps ?? exercise.targetReps,
    targetWeight: options.targetWeight ?? exercise.targetWeight,
    actualReps: options.actualReps ?? defaultActualReps(options.targetReps ?? exercise.targetReps),
    actualWeight: options.actualWeight ?? options.targetWeight ?? exercise.targetWeight,
    completed: Boolean(options.completed),
    skipped: Boolean(options.skipped),
  };
}

export function normalizeSetEntry(entry = {}, exercise = {}, index = 0, options = {}) {
  const generateId = options.generateId || ((prefix) => fallbackId(prefix));
  const setNumber = Number(entry.setNumber ?? entry.set_number ?? index + 1);
  const targetReps = entry.targetReps ?? entry.target_reps ?? exercise.targetReps;
  const targetWeight = entry.targetWeight ?? entry.target_weight ?? exercise.targetWeight;

  return {
    id: entry.id || generateId('set'),
    setNumber: Number.isFinite(setNumber) ? setNumber : index + 1,
    targetReps,
    targetWeight,
    actualReps: entry.actualReps ?? entry.reps ?? defaultActualReps(targetReps),
    actualWeight: entry.actualWeight ?? entry.weight ?? targetWeight,
    completed: Boolean(entry.completed),
    skipped: Boolean(entry.skipped),
    ...(Number.isFinite(entry.completedOrder) ? { completedOrder: entry.completedOrder } : {}),
  };
}

export function initializeSetLogs(session = {}, persistedSetLogs = {}, options = {}) {
  const logs = {};
  const groups = Array.isArray(session.groups)
    ? session.groups
    : canonicalSessionFromLegacyBlocks(session, options).groups;
  const persisted = persistedSetLogs && typeof persistedSetLogs === 'object' ? persistedSetLogs : {};

  for (const group of groups || []) {
    for (const exercise of group.exercises || []) {
      const rawEntries = Array.isArray(persisted[exercise.id]) ? persisted[exercise.id] : null;
      logs[exercise.id] = rawEntries
        ? rawEntries.map((entry, index) => normalizeSetEntry(entry, exercise, index, options))
        : buildSetEntries(exercise, options);
    }
  }

  return logs;
}

export function addSetToExerciseLogs(setLogs = {}, exerciseId, exercise = {}, options = {}) {
  if (!exerciseId) return { ...setLogs };
  const existingEntries = Array.isArray(setLogs[exerciseId]) ? setLogs[exerciseId] : [];
  const nextSet = createSetEntry(exercise, {
    ...options,
    setNumber: options.setNumber ?? existingEntries.length + 1,
  });

  return {
    ...setLogs,
    [exerciseId]: [...existingEntries, nextSet],
  };
}

export function updateSetLogEntry(setLogs = {}, exerciseId, setId, updates = {}) {
  const existingEntries = Array.isArray(setLogs[exerciseId]) ? setLogs[exerciseId] : [];
  return {
    ...setLogs,
    [exerciseId]: existingEntries.map((entry) => (
      entry.id === setId ? { ...entry, ...updates } : entry
    )),
  };
}

export function estimateExerciseTargetSeconds(exercise = {}, options = {}) {
  const workingSetSeconds = toPositiveInt(
    exercise.workingSetSeconds ?? exercise.workingSetTimeSeconds,
    options.defaultWorkingSetSeconds ?? DEFAULT_WORKING_SET_SECONDS,
  );
  const restSeconds = toPositiveInt(
    exercise.restSeconds,
    options.defaultRestSeconds ?? DEFAULT_REST_SECONDS,
  );
  const targetSets = toPositiveInt(exercise.targetSets, 0);
  return targetSets * (workingSetSeconds + restSeconds);
}

export function estimateGroupTargetSeconds(group = {}, options = {}) {
  const mode = options.mode || TARGET_TIME_MODE.LEGACY_SUM;
  const exercises = Array.isArray(group.exercises) ? group.exercises : [];
  if (mode === TARGET_TIME_MODE.LEGACY_SUM || group.kind !== GROUP_KIND.SUPERSET || exercises.length < 2) {
    return exercises.reduce((total, exercise) => total + estimateExerciseTargetSeconds(exercise, options), 0);
  }

  const rounds = Math.max(...exercises.map((exercise) => toPositiveInt(exercise.targetSets, 0)), 0);
  let total = 0;
  for (let round = 1; round <= rounds; round += 1) {
    const activeExercises = exercises.filter((exercise) => toPositiveInt(exercise.targetSets, 0) >= round);
    activeExercises.forEach((exercise, index) => {
      total += toPositiveInt(
        exercise.workingSetSeconds ?? exercise.workingSetTimeSeconds,
        options.defaultWorkingSetSeconds ?? DEFAULT_WORKING_SET_SECONDS,
      );
      if (index < activeExercises.length - 1) {
        total += options.interExerciseRestSeconds ?? DEFAULT_INTER_EXERCISE_REST_SECONDS;
      }
    });
    if (activeExercises.length) {
      const restSource = activeExercises[activeExercises.length - 1];
      total += toPositiveInt(
        restSource.restSeconds,
        options.defaultRestSeconds ?? DEFAULT_REST_SECONDS,
      );
    }
  }
  return total;
}

export function estimateSessionTargetSeconds(sessionOrGroups = {}, options = {}) {
  const groups = Array.isArray(sessionOrGroups)
    ? sessionOrGroups
    : Array.isArray(sessionOrGroups.groups)
      ? sessionOrGroups.groups
      : canonicalSessionFromLegacyBlocks(sessionOrGroups, options).groups;
  return groups.reduce((total, group) => total + estimateGroupTargetSeconds(group, options), 0);
}

function toLocalDateString(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function completedPayloadFromWorkoutResult(result = {}, options = {}) {
  const completedSets = [];
  Object.entries(result.setLogs || {}).forEach(([exerciseId, entries]) => {
    (Array.isArray(entries) ? entries : []).forEach((entry) => {
      if (!entry.completed || entry.skipped) return;
      completedSets.push({
        exercise_id: exerciseId,
        set_number: entry.setNumber,
        weight: entry.actualWeight,
        reps: entry.actualReps,
        target_weight: entry.targetWeight,
        target_reps: entry.targetReps,
      });
    });
  });

  return {
    session_id: result.sessionId || result.id || options.sessionId,
    completed_sets: completedSets,
    started_at: result.startedAt,
    finished_at: result.finishedAt,
    date: toLocalDateString(result.finishedAt),
    note: options.note || '',
    time_budget: options.timeBudget || result.timeBudget || 'medium',
  };
}


// Remove/restore by stable IDs so other edits made after deletion are preserved.
export function removeSessionSet(setLogs, exerciseId, setId) {
  const entries = setLogs[exerciseId] || [];
  const index = entries.findIndex(entry => entry.id === setId);
  if (index < 0) return null;
  return {
    deleted: { exerciseId, entry: entries[index], index },
    setLogs: {
      ...setLogs,
      [exerciseId]: entries.filter(entry => entry.id !== setId)
        .map((entry, i) => ({ ...entry, setNumber: i + 1 })),
    },
  };
}

export function restoreSessionSet(setLogs, deleted) {
  if (!deleted || !Array.isArray(setLogs[deleted.exerciseId])) return setLogs;
  const entries = setLogs[deleted.exerciseId];
  if (entries.some(entry => entry.id === deleted.entry.id)) return setLogs;
  const restored = [...entries];
  restored.splice(Math.min(deleted.index, restored.length), 0, deleted.entry);
  return {
    ...setLogs,
    [deleted.exerciseId]: restored.map((entry, i) => ({ ...entry, setNumber: i + 1 })),
  };
}


export function splitSupersetGroup(groups, index) {
  const group = groups[index];
  if (group?.kind !== GROUP_KIND.SUPERSET || group.exercises.length < 2) return groups;
  const singles = group.exercises.map((exercise, i) => {
    const { supersetPairId, ...sourceMeta } = exercise.sourceMeta || {};
    return {
      ...group,
      id: i === 0 ? group.id : `${group.id}:single:${exercise.id}`,
      kind: GROUP_KIND.SINGLE,
      exercises: [{ ...exercise, sourceMeta }],
    };
  });
  return [...groups.slice(0, index), ...singles, ...groups.slice(index + 1)];
}
