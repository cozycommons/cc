import { defineFixture, defineFlow, defineProject, defineScreen, http, json } from '@cozy/canvas';

const weekday = [
  0, 0, 0, 0, 0, 0, 22, 48, 72, 65, 58, 62, 74, 68, 64, 78, 112, 168, 205, 188, 140, 88, 34, 12,
];
const week = {
  from: '2025-12-01',
  to: '2026-12-01',
  samples: 14210,
  hours: Array.from({ length: 7 }, () => weekday),
};

const quietMorning = defineFixture('vital.quiet', {
  label: 'Quiet Morning',
  now: '2026-12-24T09:18:00-05:00',
  handlers: [
    http.get('/api/vital/now', () => json({ people: 38, at: '2026-12-24T09:15:00-05:00', typical: 65 })),
    http.get('/api/vital/week', () => json(week)),
  ],
});

const peakEvening = defineFixture('vital.peak', {
  label: 'Peak Evening',
  now: '2026-12-24T18:32:00-05:00',
  handlers: [
    http.get('/api/vital/now', () => json({ people: 232, at: '2026-12-24T18:30:00-05:00', typical: 205 })),
    http.get('/api/vital/week', () => json(week)),
  ],
});

const offline = defineFixture('vital.offline', {
  label: 'Offline / Error',
  now: '2026-12-24T18:32:00-05:00',
  handlers: [
    http.get('/api/vital/now', () => json({ error: 'Upstream unavailable' }, { status: 503 })),
    http.get('/api/vital/week', () => json(week)),
  ],
});

const VitalScreen = defineScreen('vital.home', {
  title: 'VITAL Occupancy',
  route: '/',
  states: {
    quietMorning: { fixture: quietMorning },
    peakEvening: { fixture: peakEvening },
    offline: { fixture: offline },
  },
});

const VitalFlow = defineFlow('vital.states', {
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
});

export default defineProject('vital', {
  title: 'VITAL',
  flows: [VitalFlow],
});
