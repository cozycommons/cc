import { defineFixture, defineFlow, defineProject, defineScreen, http, json } from '@cozy/canvas';

export const workoutCanvasUser = { id: 'canvas-workout-sample', user_metadata: { name: 'Sample Workout User' } };
const SAMPLE_SETTINGS = { working_time_per_set_seconds: 90 };
const SAMPLE_EXERCISES = [
  { id: 'ex-bench', name: 'Incline Dumbbell Press', primary: ['chest'], equipment: 'Dumbbell', pattern: 'Horizontal Push' },
  { id: 'ex-row', name: 'Chest-Supported Row', primary: ['back'], equipment: 'Machine', pattern: 'Horizontal Pull' },
  { id: 'ex-squat', name: 'Bulgarian Split Squat', primary: ['quads'], equipment: 'Dumbbell', pattern: 'Knee Dominant' },
].map((exercise) => ({ ...exercise, target_reps: [8, 12] }));
const exercises = new Map(SAMPLE_EXERCISES.map((exercise) => [exercise.id, exercise]));
const preferences = new Map();
let settings = SAMPLE_SETTINGS;

const signedIn = defineFixture('workout.signed-in', {
  label: 'Signed-in User',
  handlers: [
    http.get('/workout/bootstrap', () => json({
      user_id: workoutCanvasUser.id,
      settings: SAMPLE_SETTINGS,
      active: null,
    })),
    http.get('/workout/health', () => json({ status: 'ok', user_id: workoutCanvasUser.id })),
    http.get('/workout/session/active', () => json(null)),
    http.get('/workout/profile/settings', () => json(settings)),
    http.put('/workout/profile/settings', async ({ request }) => {
      settings = await request.json();
      return json(settings);
    }),
    http.get('/workout/exercises/detail', () => json([...exercises.values()])),
    http.patch('/workout/exercises/:id', async ({ params, request }) => {
      const exercise = exercises.get(params.id);
      if (!exercise) return json({ detail: 'Exercise not found' }, { status: 404 });
      const patch = await request.json();
      const updated = { ...exercise, ...patch };
      exercises.set(exercise.id, updated);
      return json(updated);
    }),
    http.get('/workout/exercises/preferences', () => json([...preferences.values()])),
    http.put('/workout/exercises/preferences', async ({ request }) => {
      const preference = await request.json();
      preferences.set(preference.exercise_id, preference);
      return json(preference);
    }),
    http.get('/workout/exercises/selectable', () => json([...exercises.values()])),
    http.get('/workout/exercises/ranked', () => json([...exercises.values()]
      .filter((exercise) => preferences.get(exercise.id)?.is_enabled !== false))),
    http.post('/workout/calendar/month', () => json({ days: [] })),
    http.get('/workout/activity/log', () => json([])),
    http.post('/workout/calendar/weekly-summary', () => json({ muscle_groups: [] })),
  ],
});

const signedOut = defineFixture('workout.signed-out', {
  label: 'Signed-out Prompt',
  handlers: [
    http.get('/workout/bootstrap', () => json({ detail: 'Unauthorized' }, { status: 401 })),
    http.get('/workout/health', () => json({ detail: 'Unauthorized' }, { status: 401 })),
  ],
});

const clickTab = (label) => (doc) => {
  const btn = Array.from(doc.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);
  if (!btn) return false;
  btn.click();
  return true;
};

const WorkoutScreen = defineScreen('workout.app', {
  title: 'Workout',
  route: '/',
  heightMode: 'viewport',
  states: {
    builder: { fixture: signedIn },
    library: { fixture: signedIn, play: clickTab('Library') },
    calendar: { fixture: signedIn, play: clickTab('Calendar') },
    profile: { fixture: signedIn, play: clickTab('Profile') },
    signedOut: { fixture: signedOut },
  },
});

const WorkoutFlow = defineFlow('workout.main', {
  title: 'Workout Navigation',
  description: 'Session builder, exercise library, calendar, profile, and signed-out gate.',
  steps: [
    {
      id: 'builder',
      screen: WorkoutScreen,
      state: 'builder',
      transitions: [
        { label: 'Signed out', to: 'signed-out', kind: 'branch' },
        { label: 'Library', to: 'library' },
      ],
    },
    { id: 'signed-out', screen: WorkoutScreen, state: 'signedOut' },
    { id: 'library', screen: WorkoutScreen, state: 'library', next: 'calendar', nextLabel: 'Calendar' },
    { id: 'calendar', screen: WorkoutScreen, state: 'calendar', next: 'profile', nextLabel: 'Profile' },
    { id: 'profile', screen: WorkoutScreen, state: 'profile' },
  ],
});

export default defineProject('workout', {
  title: 'Workout',
  flows: [WorkoutFlow],
});
