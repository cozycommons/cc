import {expect, it} from 'vitest';
import {Board} from './board.js';
import {features} from './evaluate.js';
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

const snapshot = {serial: 7, current: 'I', board: [], hold: null, queue: ['T', 'I', 'Z', 'O'], canHold: true};

it('preserves the original Balanced profile and does not expose Survival as a setting', () => {
  expect(practicePlan(snapshot)).toEqual(practicePlan({...snapshot, focus: 'balanced'}));
  for (const focus of ['survive', 'x', 'constructor']) {
    expect(practicePlan({...snapshot, focus})).toEqual({serial: 7, ghosts: [], hint: null});
  }
});

it('takes the T-spin double, and preserves the slot when the T is one piece away', () => {
  const board = ['#####.####', '#####.####', '####...###', '####..####', '#####.####', '......#...', '.....##...'];
  const input = {...snapshot, board, focus: 'tspin', canHold: false};
  expect(practicePlan({...input, current: 'T'}).hint).toMatchObject({reason: 'T-spin double', danger: false});
  expect(practicePlan({...input, current: 'O'}).hint).toMatchObject({reason: 'keeps the T-slot open'});
});

it('picks a single that opens a covered hole when asked to dig out', () => {
  const board = ['.#########', '####.#####', '.#...###..', '.......#..', '.#.....#..'];
  const input = {...snapshot, board};
  const dig = practicePlan({...input, focus: 'downstack'});
  const balanced = practicePlan(input);
  expect(dig.hint).toMatchObject({piece: 'I', reason: 'clears a single', focus: 'downstack'});
  expect(dig.ghosts[0]).not.toEqual(balanced.ghosts[0]);
  const well = Board.fromRows(board);
  expect(features(well.place(dig.ghosts[0].cells).board).holes).toBeLessThan(features(well).holes);
});

it('overrides a strategic focus under pressure and returns to it when the stack is lower', () => {
  const board = Array(13).fill('#.........');
  const result = practicePlan({...snapshot, board, focus: 'tspin'});
  expect(result.hint).toMatchObject({focus: 'survive', danger: true});
  const after = Board.fromRows(board).place(result.ghosts[0].cells);
  expect(after.lines > 0 || features(after.board).maxHeight <= 13).toBe(true);
  const risky = ['.##.......', '.##.......', '.##.......', '###.......', '#.........',
    '#.........', '#.........', '#.........', '#.........'];
  expect(practicePlan({...snapshot, board: risky, focus: 'clean'}).hint).toMatchObject({focus: 'survive', danger: true});
  expect(practicePlan({...snapshot, focus: 'tspin'}).hint).toMatchObject({focus: 'tspin', danger: false});
});

it('keeps a stack lower instead of preserving a speculative setup', () => {
  const board = ['######....', '##........'];
  const input = {...snapshot, board, queue: ['T', 'O']};
  const balanced = practicePlan(input), clean = practicePlan({...input, focus: 'clean'});
  expect(clean.hint.reason).toBe('clears a single');
  expect(clean.ghosts[0]).not.toEqual(balanced.ghosts[0]);
  const well = Board.fromRows(board);
  expect(features(well.place(clean.ghosts[0].cells).board).maxHeight)
    .toBeLessThan(features(well.place(balanced.ghosts[0].cells).board).maxHeight);
});
