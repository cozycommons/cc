import {Board, HEIGHT, WIDTH} from './board.js';
import {FOCUS, features} from './evaluate.js';
import {isPracticeFocus} from './focus.js';
import {plan} from './plan.js';
import {PIECES} from './srs.js';

export function practicePlan({serial, board, current, hold, queue, canHold, focus = 'balanced'}) {
  if (!Number.isSafeInteger(serial) || !Array.isArray(board) || board.length > HEIGHT ||
      !board.every(row => typeof row === 'string' && row.length === WIDTH && /^[.#]+$/.test(row)) ||
      !PIECES.includes(current) || (hold !== null && !PIECES.includes(hold)) ||
      !Array.isArray(queue) || queue.length > 5 || !queue.every(piece => PIECES.includes(piece)) ||
      typeof canHold !== 'boolean' || !isPracticeFocus(focus)) return {serial, ghosts: [], hint: null};
  const well = Board.fromRows(board);
  const {maxHeight, holes} = features(well);
  const danger = maxHeight >= 12 || (maxHeight >= 9 && holes >= 3);
  const effective = danger ? 'survive' : focus;
  const steps = plan({board: well, current, hold, queue, canHold, profile: FOCUS[effective], depth: 2, beam: 3});
  return {serial,
    ghosts: steps.map(({piece, cells}, i) => ({kind: 'ghost', piece, cells, n: i + 1})),
    hint: steps[0] ? {piece: steps[0].piece, hold: steps[0].useHold, reason: steps[0].reasons[0], focus: effective, danger} : null};
}
