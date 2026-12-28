import { expect, it } from 'vitest';
import { clock, trackRuns } from './runs.js';

function play(huds) {
  const runs = [];
  let time = 0;
  const track = trackRuns((run) => runs.push(run), () => time);
  for (const hud of huds) {
    track(hud);
    time += 1000;
  }
  return runs;
}

it('records each trail and zoo level once, with the points it earned', () => {
  const runs = play([
    { level: 1, score: 0 },
    { level: 1, score: 0, broken: 3 },
    { bonus: true, level: 1, score: 0 },
    { level: 2, score: 700 },
    { hunt: { phase: 'won' }, level: 2, score: 700 },
    { level: 3, score: 1700 },
    { ending: true, speaker: 'Bram', line: 'The door!' },
    { level: 4, score: 1700 },
    { maze: 'search', level: 5 },
    (previous) => ({ ...previous, line: 1 }),
    { level: 6, score: 1700 },
    { finishedTrail: true, level: 6, score: 1700 },
    { level: 1, score: 0 },
  ]);
  expect(runs).toEqual([
    { level: 1, score: 700, duration_ms: 3000 },
    { level: 2, score: 1700, duration_ms: 2000 },
    { level: 3, score: 1700, duration_ms: 2000 },
    { level: 4, score: 1700, duration_ms: 1000 },
    { level: 5, score: 1700, duration_ms: 2000 },
    { level: 6, score: 1700, duration_ms: 1000 },
  ]);
});

it('ignores a finished quest, which is not a finished level', () => {
  expect(play([{ level: 1, score: 0, complete: true }, { level: 1, score: 0, complete: true }])).toEqual([]);
});

it('records a freeway once per win and times the replay from its start', () => {
  const won = { rush: true, level: 7, won: true };
  const riding = { rush: true, level: 7, won: false };
  expect(play([riding, riding, won, { ...won, caption: 'Whoa' }, riding, won])).toEqual([
    { level: 7, score: 0, duration_ms: 2000 },
    { level: 7, score: 0, duration_ms: 1000 },
  ]);
});

it('follows the manor rooms from the crossing to the hall', () => {
  const rooms = [0, 1, 10, 11, 2, 12, 13, 14].map((level) => ({ haunt: true, level }));
  const runs = play([{ rush: true, level: 9 }, ...rooms, { haunt: true, level: 14, complete: true }, { haunt: true, level: 10 }]);
  expect(runs.map(({ level }) => level)).toEqual([9, 10, 11, 12, 13, 14]);
});

it('formats a time', () => {
  expect([0, 59_400, 61_000, 754_000].map(clock)).toEqual(['0:00', '0:59', '1:01', '12:34']);
});
