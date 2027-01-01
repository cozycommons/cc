import { expect, test } from 'vitest';
import { ordering } from '../src/planning';

test.each([
  ['Horizontal Push', ['Chest'], 1], ['Vertical Pull', ['Lats'], 1],
  ['Knee Dominant', ['Quads'], 2], ['Hip Hinge', ['Hamstrings'], 2],
  ['Isolation Push', ['Triceps'], 3], ['Lateral / Raise', ['Lateral Delt'], 3],
  ['Isolation Legs', ['Calves'], 4], ['Other', ['Adductors'], 4],
  ['Core', ['Core'], 5], ['Knee Dominant', ['Core'], 5],
])('%s is placed in its category independently of superset availability', (pattern, primary, expected) => {
  const ex = { pattern, primary };
  expect(ordering(ex)).toBe(expected);
  expect(ordering({ ...ex, superset_with: ['other'] })).toBe(expected);
});
