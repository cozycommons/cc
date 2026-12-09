/**
 * Active workout state machine states (one superset round).
 *
 * STATE 1: Doing A1 — A1 expanded/active, A2 collapsed/dimmed
 * STATE 2: Inter-exercise rest (30 s) — blue banner, A2 expands to preview
 * STATE 3: Doing A2 — A2 expanded/active, A1 collapsed/dimmed
 * STATE 4: Between-round rest (exercise-specific) — neutral gray banner
 */
export const WORKOUT_STATE = {
  DOING_A1: 'DOING_A1',
  INTER_EXERCISE_REST: 'INTER_EXERCISE_REST',
  DOING_A2: 'DOING_A2',
  BETWEEN_ROUND_REST: 'BETWEEN_ROUND_REST',
};

/** Default inter-exercise rest in seconds (A1 → A2). */
export const INTER_EXERCISE_REST_SECONDS = 30;

/** Fallback between-round rest in seconds (A2 → next A1). */
export const DEFAULT_BETWEEN_ROUND_REST_SECONDS = 90;

/**
 * Generate a unique ID (simple, no external deps).
 */
export function uid() {
  return Math.random().toString(36).slice(2, 10);
}

// ---------------------------------------------------------------------------
// Mock data — used for development / demo until session builder is wired up.
// ---------------------------------------------------------------------------

/**
 * A mock superset session with two superset blocks.
 * Each block contains two exercises (A1 & A2), each with a target number of
 * sets, target reps and weight.
 *
 * The structure mirrors what the session builder will produce.
 */
export const MOCK_SESSION = {
  id: 'session-demo-1',
  timeBudget: 'medium',
  effortLevel: 'medium',
  startedAt: null,
  finishedAt: null,
  note: '',
  blocks: [
    {
      id: 'block-1',
      label: 'Superset A',
      exercises: [
        {
          id: 'ex-bench',
          name: 'Dumbbell Bench Press',
          movementPattern: 'horizontal push',
          primaryMuscles: ['chest'],
          secondaryMuscles: ['triceps', 'front delts'],
          formCue: 'Retract shoulder blades. Lower until upper arms are parallel to floor. Drive up without locking out.',
          restSeconds: 90,
          transitionHint: 'Move to cable station',
          targetSets: 3,
          targetReps: 10,
          targetWeight: 55,
          fatigueCost: 3,
        },
        {
          id: 'ex-cable-row',
          name: 'Seated Cable Row',
          movementPattern: 'horizontal pull',
          primaryMuscles: ['back', 'lats'],
          secondaryMuscles: ['biceps', 'rear delts'],
          formCue: 'Sit tall, pull to lower chest, squeeze shoulder blades at contraction.',
          restSeconds: 90,
          transitionHint: 'Move to bench',
          targetSets: 3,
          targetReps: 10,
          targetWeight: 120,
          fatigueCost: 3,
        },
      ],
    },
    {
      id: 'block-2',
      label: 'Superset B',
      exercises: [
        {
          id: 'ex-ohp',
          name: 'Dumbbell Shoulder Press',
          movementPattern: 'vertical push',
          primaryMuscles: ['shoulders'],
          secondaryMuscles: ['triceps'],
          formCue: 'Press straight up, avoid arching back. Control the negative.',
          restSeconds: 90,
          transitionHint: 'Grab pull-up bar',
          targetSets: 3,
          targetReps: 10,
          targetWeight: 40,
          fatigueCost: 3,
        },
        {
          id: 'ex-lat-pulldown',
          name: 'Lat Pulldown',
          movementPattern: 'vertical pull',
          primaryMuscles: ['lats', 'back'],
          secondaryMuscles: ['biceps'],
          formCue: 'Lean slightly back, pull bar to upper chest, control the return.',
          restSeconds: 90,
          transitionHint: 'Move to shoulder press bench',
          targetSets: 3,
          targetReps: 10,
          targetWeight: 130,
          fatigueCost: 3,
        },
      ],
    },
  ],
};
