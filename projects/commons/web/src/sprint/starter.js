export const READY_SECONDS = [5, 10, 20, 30];
export const SET_HOLDS = {
  steady: { label: 'Steady', range: [2, 2] },
  race: { label: 'Race', range: [1.5, 2.5] },
  tricky: { label: 'Tricky', range: [1, 4] },
};
export const DEFAULTS = { ready: 10, hold: 'race' };
const MARKS_SECONDS = [6, 9];
const KEY = 'cozy-sprint';

const between = ([low, high], random) => low + (high - low) * random();

export function planStart({ ready, hold }, random = Math.random) {
  return { ready, marks: between(MARKS_SECONDS, random), set: between(SET_HOLDS[hold].range, random) };
}

export function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY)) ?? {};
    return {
      ready: READY_SECONDS.includes(saved.ready) ? saved.ready : DEFAULTS.ready,
      hold: Object.hasOwn(SET_HOLDS, saved.hold) ? saved.hold : DEFAULTS.hold,
    };
  } catch { return DEFAULTS; }
}

export function saveSettings(settings) {
  try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch { /* Storage can be blocked. */ }
}

// Calls back with each phase. `sound.gun(delay)` queues the shot on the audio clock and
// returns when it will be heard, on the performance.now() clock.
export function runStart(plan, sound, onPhase) {
  const timers = [];
  let cancelGun;
  const after = (seconds, run) => timers.push(setTimeout(run, seconds * 1000));
  onPhase('ready');
  after(plan.ready, () => {
    sound.say('On your marks');
    onPhase('marks');
    after(plan.marks, () => {
      sound.say('Set');
      onPhase('set');
      const gun = sound.gun(plan.set);
      cancelGun = gun.cancel;
      after(Math.max(0, gun.at - performance.now()) / 1000, () => onPhase('go', gun.at));
    });
  });
  return () => {
    timers.forEach(clearTimeout);
    cancelGun?.();
    sound.hush();
  };
}
