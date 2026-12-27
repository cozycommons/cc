import {Board, HEIGHT, WIDTH} from './board.js';
import {tSpin} from './search.js';
import {PIECES, SHAPES, cellsOf} from './srs.js';

/** The engine's rank tiers. A lower rank never hears about what comes later. */
export const RANKS = {
  DC: {label: 'D–C', focus: 'Flat stacking and a clean well'},
  BA: {label: 'B–A', focus: 'Digging down to garbage holes'},
  S: {label: 'S', focus: 'T-Spin setups and back-to-back'},
  SSU: {label: 'SS–U', focus: 'Defending and digging under pressure'},
};
export const DEFAULT_RANK = 'BA';
export const isRank = rank => Object.hasOwn(RANKS, rank);

const LOCKS_PER_HINT = 10;
const HINT_LOCKS = 3;

/** Lets through at most one hint in any ten locks, and only for a clear mistake. */
export function createHintGate() {
  let shownAt = -Infinity;
  return {
    offer(lock, report) {
      const salient = ['mistake', 'blunder'].includes(report.estimated_advantage.grade);
      if (!salient || !report.live_hint || lock - shownAt < LOCKS_PER_HINT) return null;
      shownAt = lock;
      return report.live_hint;
    },
    /** Whether the last hint is still worth showing. */
    isFresh: lock => lock - shownAt < HINT_LOCKS,
  };
}

const GHOST_OPACITY = [0.75, 0.45, 0.2, 0];

/** Ghosts fade as good placements come in a row and return after a miss. */
export function createGhostFade() {
  let streak = 0;
  return {
    record(report) {streak = report.estimated_advantage.about_equal ? streak + 1 : 0;},
    opacity: unaided => unaided ? 0 : GHOST_OPACITY[Math.min(streak, GHOST_OPACITY.length - 1)],
  };
}

const ROTATION = ['north', 'east', 'south', 'west'];
// The engine places a piece by its pivot, `srs.js` by the corner of its box.
const PIVOT = {I: [[1, 2], [2, 2], [2, 1], [1, 1]]};
const pivotOf = (piece, r) => PIVOT[piece]?.[r] ?? [1, 1];

/** Turns a box position from `srs.js` into the engine's move. */
export function toMove(piece, {x, y, r}, hold = false) {
  const [px, py] = pivotOf(piece, r);
  return {hold, piece, rotation: ROTATION[piece === 'O' ? 0 : r], x: x + px, y: y + py};
}

export function moveCells({piece, rotation, x, y}) {
  const r = ROTATION.indexOf(rotation);
  const [px, py] = pivotOf(piece, r);
  return cellsOf(piece, {x: x - px, y: y - py, r});
}

/** What a T may have scored if turning it was the last input, best first. */
export const SPUN = ['full', 'mini', 'none'];

/**
 * What a piece resting here scored, likeliest first. The movie does not report how it got there. A
 * T in a real slot was spun in, but one that only fits a mini was most likely just dropped.
 */
function likelySpins(board, piece, state) {
  const spin = piece === 'T' ? tSpin(board, state) : 'none';
  return {full: SPUN, mini: ['none', 'mini', 'full'], none: ['none']}[spin];
}

const FRESH = {combo: -1, b2b: 0};

/** The engine's position from a spawn event, or null if the event is not a Sprint well. */
export function toPosition({board, current, hold, queue, canHold}, {combo, b2b} = FRESH) {
  if (!Array.isArray(board) || board.length > HEIGHT ||
      !board.every(row => typeof row === 'string' && row.length === WIDTH && /^[.#]+$/.test(row)) ||
      !PIECES.includes(current) || (hold !== null && !PIECES.includes(hold)) ||
      !Array.isArray(queue) || queue.length > 6 || !queue.every(piece => PIECES.includes(piece)) ||
      typeof canHold !== 'boolean') return null;
  return {ruleset: 'tetris_friends', board: [...board].reverse(), active: current, hold,
    hold_available: canHold, queue, combo, b2b};
}

export const boardOf = position => Board.fromRows([...position.board].reverse());

/** The piece that hold brings in, or null. */
export const heldPiece = ({hold, hold_available, queue}) => hold_available ? hold ?? queue[0] ?? null : null;

/** Finds the lock that turns one spawn's board into the next one's, or null if none does. */
export function inferLock(before, after) {
  const board = boardOf(before), target = boardOf(after).key();
  const top = Math.min(HEIGHT - 4, Math.max(...board.heights()) + 1);
  const choices = [[before.active, false, before.hold], [heldPiece(before), true, before.active]];
  for (const [piece, hold, left] of choices) {
    if (!piece || left !== after.hold) continue;
    for (let r = 0; r < (piece === 'O' ? 1 : SHAPES[piece].length); r++) {
      for (let x = -2; x < WIDTH; x++) {
        for (let y = -2; y <= top; y++) {
          const state = {x, y, r}, cells = cellsOf(piece, state);
          if (!board.fits(cells) || board.fits(cellsOf(piece, {x, y: y - 1, r}))) continue;
          const {board: next, lines} = board.place(cells);
          if (next.key() !== target) continue;
          return {played: toMove(piece, state, hold), spins: likelySpins(board, piece, state), lines};
        }
      }
    }
  }
  return null;
}

/** Combo and back-to-back after a lock, counted as the engine does. */
export function streakAfter({combo, b2b}, {lines, spin}) {
  if (!lines) return {combo: -1, b2b};
  return {combo: combo + 1, b2b: lines === 4 || spin !== 'none' ? b2b + 1 : 0};
}

/** The position after a drill's move. `outcome` is the engine's, so nothing is judged twice. */
export function advance(position, move, outcome) {
  const queue = [...position.queue];
  const hold = move.hold ? position.active : position.hold ?? null;
  if (move.hold && !position.hold) queue.shift();
  const board = boardOf(position);
  const cells = moveCells(move);
  const dug = [...new Set(cells.map(([, y]) => y))].filter(y => y < (position.garbage_rows ?? 0) &&
    Array.from({length: WIDTH}, (_, x) => board.filled(x, y) || cells.some(([cx, cy]) => cx === x && cy === y)).every(Boolean));
  const [batch] = position.garbage ?? [];
  const rows = board.place(cells).board.toRows().reverse();
  const rise = batch && '#'.repeat(batch.hole_hint) + '.' + '#'.repeat(WIDTH - 1 - batch.hole_hint);
  const lines = (batch?.lines ?? 0) - (outcome.attack - outcome.sent) - outcome.garbage_risen;
  return {...position, ...streakAfter(position, outcome), hold, hold_available: true,
    board: [...rows, ...Array(outcome.garbage_risen).fill(rise)],
    active: queue.shift() ?? null, queue,
    garbage_rows: (position.garbage_rows ?? 0) - dug.length + outcome.garbage_risen,
    garbage: lines > 0 ? [{...batch, lines, grace_ms: 500}] : []};
}

/** What a player at `rank` is told about each fact. Facts outside this list stay unsaid. */
const FACTS = {
  covered_holes: ['DC', 'Buried holes'],
  bumpiness: ['DC', 'Steps between columns'],
  peak_height: ['DC', 'Highest row, with queued garbage'],
  garbage_access: ['BA', 'Clears to the garbage hole'],
  back_to_back: ['BA', 'Back-to-back alive'],
  lines_sent: ['BA', 'Lines sent'],
  t_spin_lines: ['S', 'Lines ready for a T-Spin'],
  i_dependency: ['S', 'Extra deep columns'],
  lines_cancelled: ['SSU', 'Garbage lines cancelled'],
  garbage_rows_rising: ['SSU', 'Garbage rows let in'],
};

/** The replayed facts where the two moves differ, worded for the report's rank. */
export function factRows(report) {
  const ranks = Object.keys(RANKS);
  return report.proven_facts.flatMap(({kind, played, best, delta}) => {
    const [tier, label] = Object.hasOwn(FACTS, kind) ? FACTS[kind] : [];
    if (!delta || !label || ranks.indexOf(tier) > ranks.indexOf(report.rank)) return [];
    return [{kind, label, played, best, delta}];
  });
}
