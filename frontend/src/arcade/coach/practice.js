import {Board, HEIGHT, WIDTH} from './board.js';
import {plan} from './plan.js';
import {PIECES} from './srs.js';

export function practicePlan({serial, board, current, hold, queue, canHold}) {
  if (!Number.isSafeInteger(serial) || !Array.isArray(board) || board.length > HEIGHT ||
      !board.every(row => typeof row === 'string' && row.length === WIDTH && /^[.#]+$/.test(row)) ||
      !PIECES.includes(current) || (hold !== null && !PIECES.includes(hold)) ||
      !Array.isArray(queue) || queue.length > 5 || !queue.every(piece => PIECES.includes(piece)) ||
      typeof canHold !== 'boolean') return {serial, ghosts: [], hint: null};
  const steps = plan({board: Board.fromRows(board), current, hold, queue, canHold, depth: 2, beam: 3});
  return {serial,
    ghosts: steps.map(({piece, cells}, i) => ({kind: 'ghost', piece, cells, n: i + 1})),
    hint: steps[0] ? {piece: steps[0].piece, hold: steps[0].useHold, reason: steps[0].reasons[0]} : null};
}
