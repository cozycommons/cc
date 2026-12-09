import {describe, it, expect} from 'vitest';
import {Board} from './board.js';
import {SHAPES, cellsKey} from './srs.js';
import {placements, finessePath, finesseFaults} from './search.js';
import {plan} from './plan.js';
import {DT_CANNON, openerStep} from './openers.js';

// Diagrams are written top row first, as players draw them.
const diagram = text => Board.fromRows(text.trim().split('\n').map(row => row.trim()).reverse());
const cells = text => text.split(' ').map(pair => pair.split(',').map(Number));
const find = (board, piece, target) => placements(board, piece).filter(p => p.key === cellsKey(target));

describe('SRS pieces', () => {
  it('turns the T clockwise to point right', () => {
    expect(cellsKey(SHAPES.T[1])).toBe(cellsKey(cells('1,0 1,1 1,2 2,1')));
    expect(cellsKey(SHAPES.I[1])).toBe(cellsKey(cells('2,0 2,1 2,2 2,3')));
  });
});

describe('finesse paths on an empty well', () => {
  const empty = new Board();
  it.each([
    ['T', '0,0 1,0 2,0 1,1', ['DL']],
    ['I', '3,0 4,0 5,0 6,0', []],
    ['O', '8,0 9,0 8,1 9,1', ['DR']],
    ['T', '0,0 0,1 0,2 1,1', ['CW', 'DL']],
  ])('%s to %s', (piece, target, path) => {
    expect(finessePath(empty, piece, cells(target))).toEqual(path);
  });
  it('turns a J upside down with two presses, since there is no 180', () => {
    expect(finessePath(empty, 'J', cells('3,1 4,1 5,1 5,0'))).toHaveLength(2);
  });
  it('counts presses over the shortest path as faults', () => {
    expect(finesseFaults(empty, 'T', cells('0,0 1,0 2,0 1,1'), 3)).toBe(2);
  });
});

// The bare DT structure from Hard Drop's walkthrough, cannon in column 5.
const SKELETON = `
  .....##...
  ......#...
  #####.####
  ####..####
  ####...###
  #####.####
  #####.####`;

describe('T-spins through SRS kicks', () => {
  it('fires the DT double and then the triple from a normal spawn', () => {
    const [double] = find(diagram(SKELETON), 'T', cells('4,2 5,2 6,2 5,1'));
    expect(double).toMatchObject({spin: 'full', lines: 2});
    const [triple] = find(double.board, 'T', cells('5,0 4,1 5,1 5,2'));
    expect(triple).toMatchObject({spin: 'full', lines: 3});
    // The triple twists in counter-clockwise from the flat T, using the last kick.
    expect(triple.path.slice(-1)).toEqual(['CCW']);
  });
  it('does not call a dropped T a spin', () => {
    const flat = find(new Board(), 'T', cells('0,0 1,0 2,0 1,1'));
    expect(flat.map(p => p.spin)).toEqual(['none']);
  });
});

describe('DT cannon template', () => {
  const build = placements => placements.reduce((board, p) => board.place(p.cells).board, new Board());
  it('uses real piece shapes', () => {
    for (const {piece, cells: target} of DT_CANNON.placements) {
      const minX = Math.min(...target.map(c => c[0])), minY = Math.min(...target.map(c => c[1]));
      const shape = cellsKey(target.map(([x, y]) => [x - minX, y - minY]));
      const fits = SHAPES[piece].some(rot => {
        const ox = Math.min(...rot.map(c => c[0])), oy = Math.min(...rot.map(c => c[1]));
        return cellsKey(rot.map(([x, y]) => [x - ox, y - oy])) === shape;
      });
      expect(fits, piece).toBe(true);
    }
  });
  it('can be stacked in some order from an empty well', () => {
    const order = [];
    const search = (board, left) => {
      if (!left.length) return true;
      for (const p of left) {
        if (!find(board, p.piece, p.cells).length) continue;
        order.push(p);
        if (search(board.place(p.cells).board, left.filter(other => other !== p))) return true;
        order.pop();
      }
      return false;
    };
    expect(search(new Board(), DT_CANNON.placements)).toBe(true);
  });
  it('finishes with a T-spin double and a T-spin triple', () => {
    let board = build(DT_CANNON.placements).place(DT_CANNON.fill).board;
    for (const [spin, lines] of [['full', 2], ['full', 3]]) {
      const target = DT_CANNON.spins[lines - 2];
      const [shot] = find(board, 'T', target.cells);
      expect(shot).toMatchObject({spin, lines});
      board = shot.board;
    }
    expect(board.toRows().length).toBeLessThanOrEqual(2);
  });
  it('points at the next placement and flags cells off the shape', () => {
    const step = openerStep(DT_CANNON, new Board(), ['O', 'S']);
    expect(step.next.map(n => n.piece)).toContain('O');
    expect(step.next.some(n => n.piece === 'S')).toBe(false); // the S needs the L under it
    const stray = new Board().place(cells('2,0 2,1 2,2 2,3')).board;
    expect(openerStep(DT_CANNON, stray, ['O']).offPattern).toContainEqual([2, 0]);
  });
});

describe('planner', () => {
  it('takes the T-spin double when the slot is ready and says so', () => {
    const [first] = plan({board: diagram(SKELETON), current: 'T', queue: ['I', 'O'], depth: 2});
    expect(first).toMatchObject({piece: 'T', spin: 'full', lines: 2});
    expect(first.reasons[0]).toBe('T-spin double');
    expect(first.keys).toMatch(/hard drop$/);
  });
  it('returns legal steps for the piece in hand and the queue', () => {
    const queue = ['T', 'S', 'Z', 'O', 'L'];
    const started = Date.now();
    const steps = plan({board: new Board(), current: 'I', queue, depth: 5});
    expect(Date.now() - started).toBeLessThan(1000);
    expect(steps).toHaveLength(5);
    let board = new Board();
    for (const step of steps) {
      const [option] = find(board, step.piece, step.cells);
      expect(option, step.piece).toBeTruthy();
      board = option.board;
      expect(step.reasons.length).toBeLessThanOrEqual(2);
    }
  });
});
