import { defineFixture, defineFlow, defineProject, defineScreen, http, json } from '@cozy/canvas';

const SAMPLE_EXERCISES = [
  { id: 'ex-bench', name: 'Incline Dumbbell Press', muscle_group: 'Chest', equipment: 'Dumbbell', is_compound: true, sets_target: 3 },
  { id: 'ex-row', name: 'Chest-Supported Row', muscle_group: 'Back', equipment: 'Machine', is_compound: true, sets_target: 3 },
  { id: 'ex-squat', name: 'Bulgarian Split Squat', muscle_group: 'Legs', equipment: 'Dumbbell', is_compound: true, sets_target: 3 },
];

const signedIn = defineFixture('workout.signed-in', {
  label: 'Signed-in User',
  handlers: [
    http.get('/workout/bootstrap', () => json({
      user_id: 'u-jason',
      settings: { dark_mode: false, jaycee_mode: false },
      active_session: null,
      exercises: SAMPLE_EXERCISES,
      preferences: {},
    })),
    http.get('/workout/health', () => json({ status: 'ok', user_id: 'u-jason' })),
    http.get('/workout/active-session', () => json(null)),
    http.get('/workout/settings', () => json({ dark_mode: false, jaycee_mode: false })),
    http.get('/workout/exercises/detail', () => json(SAMPLE_EXERCISES)),
    http.get('/workout/exercises/selectable', () => json(SAMPLE_EXERCISES)),
    http.get('/workout/exercises/preferences', () => json({})),
    http.get('/workout/exercises/ranked', () => json(SAMPLE_EXERCISES)),
    http.get('/workout/calendar', () => json({ days: [], summary: { total_sessions: 4 } })),
    http.get('/workout/activity', () => json([])),
    http.get('/workout/weekly-summary', () => json({ week_start: '2026-12-20', muscle_groups: {}, total_sets: 24 })),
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
