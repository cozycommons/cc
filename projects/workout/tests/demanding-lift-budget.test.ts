import { expect, test } from 'vitest';
import { isDemanding } from '../src/planning';
import { history, rank } from '../src/ranking';
import { Repository, type Exercise, tables } from '../src/repository';
import { alternatives } from '../src/session-preview';
import { harness } from './harness';

test.each([[0, false], [3, false], [3.9, false], [4, true], [5, true], ['4', true], [null, false], ['unknown', false]])(
  'demanding classification comes from fatigue cost %s', (fatigue_cost, expected) => {
    expect(isDemanding({ id: 'custom-movement', fatigue_cost })).toBe(expected);
  },
);
test.each([1800, 3600, undefined])('reserves two demanding slots and admits lighter work, budget %s', budget => {
  const app = harness();
  try {
    const library: Exercise[] = [
      { id: 'push', name: 'Push', primary: ['Chest'], fatigue_cost: 4 },
      { id: 'pull', name: 'Pull', primary: ['Lats'], fatigue_cost: 4 },
      { id: 'legs', name: 'Legs', primary: ['Quads'], fatigue_cost: 5 },
      { id: 'curl', name: 'Curl', primary: ['Biceps'], fatigue_cost: 2 },
      { id: 'core', name: 'Core', primary: ['Core'], fatigue_cost: 2 },
    ];
    const repo = new Repository(app.storage);
    repo.saveProfile({ working_time_per_set_seconds: 75 });
    for (const ex of library.slice(0, 3)) repo.updateOverride(ex.id, { favorite: true });
    const { ranked } = rank(repo, history([]), Date.parse('2026-11-20T18:00:00Z'), library, budget);
    const chosen = new Set(ranked.map(row => row.id));
    expect(library.filter(ex => chosen.has(ex.id) && isDemanding(ex))).toHaveLength(2);
    expect(library.some(ex => chosen.has(ex.id) && !isDemanding(ex))).toBe(true);
    expect(ranked.reduce((n, row) => n + row.total_time_seconds, 0)).toBeLessThanOrEqual(budget ?? Infinity);
  } finally { app.close(); }
});

test.each([
  { adjacent: ['a','b'], sourceCost: 3, allowHeavy: false }, { adjacent: ['a'], sourceCost: 3, allowHeavy: true },
  { adjacent: ['a'], sourceCost: 4, allowHeavy: true }, { adjacent: ['a','b'], sourceCost: 4, allowHeavy: false },
])('swap respects occupied demanding slots $adjacent (source fatigue $sourceCost)', ({ adjacent, sourceCost, allowHeavy }) => {
  const app = harness();
  try {
    const repo = new Repository(app.storage);
    const library = [
      { id: 'a', name: 'A', pattern: 'Horizontal Push', fatigue_cost: 4 },
      { id: 'b', name: 'B', pattern: 'Knee Dominant', fatigue_cost: 5 },
      { id: 'source', name: 'Source', pattern: 'Vertical Pull', fatigue_cost: sourceCost },
      { id: 'heavy', name: 'Heavy', pattern: 'Vertical Pull', fatigue_cost: 4 },
      { id: 'light', name: 'Light', pattern: 'Vertical Pull', fatigue_cost: 3 },
    ];
    for (const [sort_order, payload] of library.entries()) repo.write(tables.library, { sort_order, payload });
    const ids = alternatives(repo, 'source', ['source', ...adjacent]).map(ex => ex.exercise_id);
    expect(ids.includes('heavy')).toBe(allowHeavy);
    expect(ids).toContain('light');
  } finally { app.close(); }
});
