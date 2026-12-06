import {expect, it} from 'vitest';
import {chooseOpponentMove} from './opponents.js';
import {cellsOf, spawnState} from './srs.js';

const spawn = (piece, board, extra = {}) => ({
  player: 1, facing: 0, solid: 0, incoming: 0, combo: 1,
  piece, board, cells: cellsOf(piece, spawnState(piece)), hold: 'I', next: ['L', 'T', 'I'], ...extra,
});

it('gives all three opponents different moves on the same board and queue', () => {
  const field = ['#########.', '#######.#.', '#.##.##...', '#.##.#....'];
  const moves = ['sprinter', 'architect', 'scrapper']
    .map(id => chooseOpponentMove(id, spawn('L', field), () => 0.9));
  expect(new Set(moves.map(move => move.actions.join(' '))).size).toBe(3);
  expect(moves.every(move => move.actions.at(-1) === 'HD' && !move.mistake)).toBe(true);
});

it('can overshoot one column, then switches to recovery from the actual board', () => {
  const field = ['#########.', '#########.', '.#..#####.', '......#...'];
  const event = spawn('T', field, {combo: 0});
  const clean = chooseOpponentMove('sprinter', event, () => 0.9);
  const miss = chooseOpponentMove('sprinter', event, () => 0.01);
  expect(miss.mistake).toBe(true);
  expect(Math.abs(clean.option.state.x - miss.option.state.x)).toBe(1);

  const after = chooseOpponentMove('sprinter', spawn('L', miss.option.board.toRows()), () => 0.01);
  expect(after).toMatchObject({recovery: true, mistake: false});
});

it('treats solid rows as pressure and only plans a fresh opponent spawn', () => {
  const event = spawn('O', Array(12).fill('##########'), {solid: 12, incoming: 2});
  expect(chooseOpponentMove('scrapper', event, () => 0.9)).toMatchObject({recovery: true});
  expect(chooseOpponentMove('sprinter', {...event, after_hold: true})).toBeNull();
  expect(chooseOpponentMove('sprinter', {...event, player: 0})).toBeNull();
});

it('makes different mistakes at the same random draw', () => {
  const ledge = ['######.###', '.#####.#.#', '.#####.#..', '.#.#.#.#..'];
  const architect = spawn('T', ledge, {incoming: 2, next: ['T', 'O', 'I']});
  const clean = chooseOpponentMove('architect', architect, () => 0.9);
  const waited = chooseOpponentMove('architect', architect, () => 0.01);
  expect(waited.mistake).toBe(true);
  expect(waited.actions).not.toEqual(clean.actions);
  expect(waited.option.lines).toBe(0);

  const combo = ['#.########', '#.########', '#..#.####.', '#....####.'];
  const scrapper = spawn('T', combo, {next: ['T', 'O', 'I']});
  expect(chooseOpponentMove('scrapper', scrapper, () => 0.9).option.lines).toBe(2);
  expect(chooseOpponentMove('scrapper', scrapper, () => 0.01)).toMatchObject({
    mistake: true, option: {lines: 1},
  });
});
