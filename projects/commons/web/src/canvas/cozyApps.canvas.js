// Workout artboards use a local fixture-only document; the other apps serve their own artboards.

import { defineFlow, defineProject, defineScreen } from '@cozy/canvas';

const VitalScreen = defineScreen('vital.home', {
  title: 'VITAL Occupancy',
  route: '/',
  states: {
    quietMorning: { fixture: 'vital.quiet' },
    peakEvening: { fixture: 'vital.peak' },
    offline: { fixture: 'vital.offline' },
  },
});

export const VitalCanvasProject = defineProject('vital', {
  title: 'VITAL',
  baseUrl: 'https://vital.cozycommons.dev',
  flows: [
    defineFlow('vital.states', {
      title: 'VITAL Occupancy States',
      description: 'Compare quiet morning, peak evening rush, and offline fallback.',
      steps: [
        {
          id: 'quiet',
          screen: VitalScreen,
          state: 'quietMorning',
          transitions: [
            { label: 'Peak rush', to: 'peak' },
            { label: 'Offline', to: 'offline', kind: 'branch' },
          ],
        },
        { id: 'peak', screen: VitalScreen, state: 'peakEvening' },
        { id: 'offline', screen: VitalScreen, state: 'offline' },
      ],
    }),
  ],
});

const PingScreen = defineScreen('ping.home', {
  title: 'Ping',
  route: '/',
  states: {
    active: { fixture: 'ping.active' },
    neverPinged: { fixture: 'ping.empty' },
    error: { fixture: 'ping.error' },
  },
});

export const PingCanvasProject = defineProject('ping', {
  title: 'Ping',
  baseUrl: 'https://ping.cozycommons.dev',
  flows: [
    defineFlow('ping.states', {
      title: 'Ping States',
      description: 'Active counter, never-pinged empty state, and error fallback.',
      steps: [
        {
          id: 'active',
          screen: PingScreen,
          state: 'active',
          transitions: [
            { label: 'Empty', to: 'empty' },
            { label: 'Error', to: 'error', kind: 'branch' },
          ],
        },
        { id: 'empty', screen: PingScreen, state: 'neverPinged' },
        { id: 'error', screen: PingScreen, state: 'error' },
      ],
    }),
  ],
});

const WorkoutScreen = defineScreen('workout.app', {
  title: 'Workout',
  route: '/workout-canvas.html',
  heightMode: 'viewport',
  states: {
    builder: { fixture: 'workout.signed-in' },
    library: { fixture: 'workout.signed-in' },
    calendar: { fixture: 'workout.signed-in' },
    profile: { fixture: 'workout.signed-in' },
    signedOut: { fixture: 'workout.signed-out' },
  },
});

export const WorkoutCanvasProject = defineProject('workout', {
  title: 'Workout',
  flows: [
    defineFlow('workout.main', {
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
    }),
  ],
});

const chefsScreens = [
  ['home', 'Cozy Chefs', '/'],
  ['roast', 'Oven roast', '/chefs/roast'],
  ['sousvide', 'Sous vide', '/chefs/sousvide'],
  ['frozen', 'From frozen', '/chefs/frozen'],
  ['fish', 'Whole roast fish', '/chefs/fish'],
  ['science', 'Science & Sources', '/chefs/science'],
].map(([id, title, route]) => ({
  id, screen: defineScreen(`chefs.${id}`, { title, route, states: { default: { fixture: 'chefs.guest' } } }),
}));

export const ChefsCanvasProject = defineProject('chefs', {
  title: 'Chefs',
  baseUrl: 'https://chefs.cozycommons.dev',
  flows: [defineFlow('chefs.techniques', {
    title: 'Cooking techniques',
    steps: chefsScreens.map((step, index) => index ? step : {
      ...step,
      transitions: chefsScreens.slice(1).map(({ id, screen }, i) => ({
        label: screen.title, to: id, kind: i ? 'branch' : 'main',
      })),
    }),
  })],
});
