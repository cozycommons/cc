import {placements} from './search.js';
import {cellsKey} from './srs.js';

const cell = text => text.split(' ').map(pair => pair.split(',').map(Number));

/**
 * Standard DT cannon, cannon on the left, from Hard Drop's "Double Triple
 * Cannon Setups" (Standard DT). `fill` is the gray area any second-bag pieces
 * may complete. The tests replay the T-spin double and triple through SRS, so
 * the template can't silently teach a shape that doesn't fire.
 */
export const DT_CANNON = {
  id: 'dt-cannon',
  title: 'DT cannon',
  source: 'https://harddrop.com/wiki/Double_Triple_Cannon_Setups',
  placements: [
    {piece: 'O', cells: cell('0,0 1,0 0,1 1,1')},
    {piece: 'L', cells: cell('3,0 4,0 5,0 5,1')},
    {piece: 'I', cells: cell('6,0 6,1 6,2 6,3')},
    {piece: 'J', cells: cell('7,0 8,0 9,0 7,1')},
    {piece: 'S', cells: cell('3,1 4,1 4,2 5,2')},
    {piece: 'Z', cells: cell('8,1 9,1 7,2 8,2')},
    {piece: 'J', cells: cell('0,2 0,3 0,4 1,4')},
    {piece: 'T', cells: cell('3,3 4,3 5,3 4,4')},
    {piece: 'L', cells: cell('3,4 3,5 3,6 2,6')},
  ],
  fill: cell('9,2 7,3 8,3 9,3 5,4 6,4 7,4 8,4 9,4'),
  // The finishing T-spin double, then the triple in the rows that remain.
  spins: [
    {piece: 'T', cells: cell('1,2 2,2 3,2 2,1'), name: 'T-spin double'},
    {piece: 'T', cells: cell('2,0 1,1 2,1 2,2'), name: 'T-spin triple'},
  ],
};

/**
 * Where a build stands against a template: placements already down, cells
 * that break the shape, and the next placements the pieces in hand can make.
 */
export function openerStep(template, board, pieces) {
  const allowed = new Set([...template.placements.flatMap(p => p.cells), ...template.fill].map(([x, y]) => x + ',' + y));
  const offPattern = [];
  board.toRows().forEach((row, y) => [...row].forEach((c, x) => {
    if (c === '#' && !allowed.has(x + ',' + y)) offPattern.push([x, y]);
  }));
  const done = template.placements.filter(p => p.cells.every(([x, y]) => board.filled(x, y)));
  const open = template.placements.filter(p => p.cells.every(([x, y]) => !board.filled(x, y)));
  const next = [];
  for (const piece of new Set(pieces.filter(Boolean))) {
    const reachable = new Map(placements(board, piece).map(option => [option.key, option]));
    for (const target of open) {
      const option = target.piece === piece && reachable.get(cellsKey(target.cells));
      if (option) next.push({piece, cells: target.cells, path: option.path});
    }
  }
  // Build from the bottom up, the way the shape supports itself.
  next.sort((a, b) => Math.min(...a.cells.map(c => c[1])) - Math.min(...b.cells.map(c => c[1])));
  return {done: done.length, total: template.placements.length, offPattern, next};
}
