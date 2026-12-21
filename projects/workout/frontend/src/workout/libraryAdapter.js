import { supersetStation } from './sessionModel.js';
const PATTERN_TO_KEY = {
  'Horizontal Push': 'horizontal_push',
  'Horizontal Pull': 'horizontal_pull',
  'Vertical Push': 'vertical_push',
  'Vertical Pull': 'vertical_pull',
  'Knee Dominant': 'knee_dominant',
  'Hip Hinge': 'hip_hinge',
  'Isolation Push': 'isolation_push',
  'Isolation Pull': 'isolation_pull',
  'Isolation Legs': 'isolation_legs',
  'Lateral / Raise': 'lateral_raise',
  Core: 'core',
};

const KEY_TO_PATTERN_LABEL = Object.fromEntries(
  Object.entries(PATTERN_TO_KEY).map(([label, key]) => [key, label]),
);

function slugify(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function toTitleCase(value) {
  return String(value || '')
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function normalizeRange(values, fallback) {
  const parsed = Array.isArray(values)
    ? values.map((value) => Number(value)).filter((value) => Number.isFinite(value))
    : [];
  if (parsed.length >= 2) return [parsed[0], parsed[1]];
  if (parsed.length === 1) return [parsed[0], parsed[0]];
  return fallback;
}

export function normalizeBackendExercise(rawExercise) {
  const exercise = rawExercise || {};
  const patternLabel = String(exercise.pattern || '').trim();
  const movementPattern = PATTERN_TO_KEY[patternLabel] || slugify(patternLabel) || 'unknown';
  const equipmentLabel = String(exercise.equipment || '').trim();
  const equipment = slugify(equipmentLabel) || 'unknown';
  const overrideSets = Number(exercise.user_sets);
  const defaultSets = Number.isInteger(overrideSets) && overrideSets > 0
    ? overrideSets : Number(exercise.sets?.[0]) || 3;
  const weight = exercise.user_working_weight ?? exercise.seeded_weight?.value;
  const seedWeight = weight == null ? NaN : Number(weight);
  const rest = Number(exercise.user_rest_seconds ?? exercise.rest_seconds ?? 90);

  return {
    id: String(exercise.id || ''),
    favorite: exercise.favorite === true,
    supersetStation: supersetStation(exercise) ?? 'none',
    name: String(exercise.name || ''),
    movementPattern,
    movementPatternLabel: patternLabel || KEY_TO_PATTERN_LABEL[movementPattern] || toTitleCase(movementPattern),
    equipment,
    equipmentLabel: equipmentLabel || toTitleCase(equipment),
    primaryMuscles: Array.isArray(exercise.primary) ? exercise.primary.map(slugify).filter(Boolean) : [],
    secondaryMuscles: Array.isArray(exercise.secondary) ? exercise.secondary.map(slugify).filter(Boolean) : [],
    defaultSets,
    repRange: normalizeRange(exercise.user_rep_range, normalizeRange(exercise.reps, [8, 12])),
    seedWeight: Number.isFinite(seedWeight) ? seedWeight : null,
    restSeconds: Number.isFinite(rest) ? rest : 90,
    recoveryHours: Number(exercise.recovery_hours) || 48,
    antagonistPairs: Array.isArray(exercise.superset_with) ? exercise.superset_with.map(String) : [],
    substitutes: Array.isArray(exercise.substitutes) ? exercise.substitutes.map(String) : [],
    formCue: String(exercise.cue || ''),
    rationale: String(exercise.why || ''),
    notes: String(exercise.user_notes ?? exercise.notes ?? ''),
  };
}

export function normalizeBackendExercises(rawExercises) {
  if (!Array.isArray(rawExercises)) return [];
  return rawExercises
    .map(normalizeBackendExercise)
    .filter((exercise) => exercise.id && exercise.name);
}

export function getMovementPatternLabel(movementPattern) {
  return KEY_TO_PATTERN_LABEL[movementPattern] || toTitleCase(movementPattern);
}

export function getMuscleLabel(muscleKey) {
  return toTitleCase(muscleKey);
}

export function getEquipmentLabel(equipmentKey) {
  return toTitleCase(equipmentKey);
}

const TIME_BUDGET = { low: 30, medium: 45, high: 60 };

/**
 * Convert a backend SessionPreview into the frontend flat-block shape.
 * Superset blocks are flattened with a shared supersetPairId.
 * Library metadata (movementPattern, primaryMuscles, etc.)
 * is merged from the normalized exerciseLibrary.
 */
export function normalizeBackendPreview(preview, exerciseLibrary) {
  if (!preview) return null;
  const exerciseMap = Object.fromEntries((exerciseLibrary || []).map((e) => [e.id, e]));
  const blocks = [];
  let supersetCounter = 0;

  for (const block of preview.blocks || []) {
    const isSuperset = block.is_superset;
    const groupId = isSuperset ? `ss-${supersetCounter++}` : null;

    for (const ex of block.exercises || []) {
      const lib = exerciseMap[ex.exercise_id];
      blocks.push({
        exerciseId: ex.exercise_id || '',
        name: ex.exercise_name || 'Unknown',
        targetSets: ex.target_sets || 3,
        targetReps: ex.target_reps || [8, 12],
        targetWeight: ex.target_weight ?? null,
        restSeconds: ex.rest_seconds || 90,
        formCue: ex.form_cue || lib?.formCue || '',
        primaryMuscles: lib?.primaryMuscles || [],
        secondaryMuscles: lib?.secondaryMuscles || [],
        movementPattern: lib?.movementPattern || '',
        notes: lib?.notes || '',
        supersetPairId: groupId,
        backendBlockIndex: block.block_index,
      });
    }
  }

  return {
    blocks,
    totalTime: Math.round(preview.total_estimated_minutes || 0),
    timeBudgetMinutes: TIME_BUDGET[preview.time_budget] || 45,
    sessionId: preview.session_id || '',
    timeBudget: preview.time_budget || 'medium',
  };
}
