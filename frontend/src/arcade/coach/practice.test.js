import {expect, it} from 'vitest';
import {practicePlan} from './practice.js';

it('offers numbered ghosts and never suggests holding again after a hold', () => {
  const plan = practicePlan({serial: 1, board: ['######....'], current: 'T',
    hold: 'I', queue: ['J', 'L'], canHold: false});
  expect(plan.ghosts.map(x => x.n)).toEqual([1, 2]);
  expect(plan.ghosts[0].piece).toBe('T');
  expect(plan.hint.hold).toBe(false);
});

it('rejects board positions outside of the Sprint well', () => {
  const result = practicePlan({serial: 2, board: ['...........'], current: 'T',
    hold: null, queue: ['J'], canHold: true});
  expect(result.ghosts).toEqual([]);
});
