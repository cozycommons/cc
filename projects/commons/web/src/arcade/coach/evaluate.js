import {WIDTH} from './board.js';
import {placements} from './search.js';

/** Shape of the stack that the scores and the spoken reasons both read. */
export function features(board) {
  const heights = board.heights();
  let holes = 0;
  for (let x = 0; x < WIDTH; x++) {
    for (let y = 0; y < heights[x] - 1; y++) if (!board.filled(x, y)) holes++;
  }
  let bumpiness = 0;
  for (let x = 0; x + 1 < WIDTH; x++) bumpiness += Math.abs(heights[x] - heights[x + 1]);
  return {
    heights, holes, bumpiness,
    height: heights.reduce((a, b) => a + b, 0),
    maxHeight: Math.max(...heights),
  };
}

// A T placement that would be a full T-spin double or triple right now.
const slotCache = new Map();
const fullRow = (1 << WIDTH) - 1;
const oneGap = new Set(Array.from({length: WIDTH}, (_, x) => fullRow ^ (1 << x)));
export function tSlot(board) {
  if (!board.rows.some(row => oneGap.has(row))) return false;
  const key = board.key();
  if (!slotCache.has(key)) {
    if (slotCache.size > 5000) slotCache.clear();
    slotCache.set(key, placements(board, 'T').some(p => p.spin === 'full' && p.lines >= 2));
  }
  return slotCache.get(key);
}

/** What a clear is worth to a versus player: spins and tetrises, not singles. */
export function clearValue({lines, spin, board}) {
  if (lines && board.isEmpty()) return 20;
  if (spin === 'full') return [0.5, 4, 9, 13][lines];
  // A mini single sends nothing; only the mini double is worth setting up.
  if (spin === 'mini') return [0, 0, 1][lines] ?? 0;
  return [0, -1.5, -1, 0.5, 7][lines];
}

export const WEIGHTS = {holes: -6, bumpiness: -0.6, height: -0.12, tower: -2, slot: 3};

const downstack = {
  id: 'downstack',
  weights: {...WEIGHTS, holes: -10, height: -0.3, tower: -4, slot: 0},
  clears: option => option.spin === 'none' && !option.board.isEmpty() ?
    [0, 1.5, 3, 4, 7][option.lines] : clearValue(option),
  towerFrom: 10,
};

export const FOCUS = {
  balanced: {id: 'balanced', weights: WEIGHTS, clears: clearValue, towerFrom: 10},
  clean: {id: 'clean', weights: {...WEIGHTS, holes: -10, bumpiness: -0.9, height: -0.15, slot: 0},
    clears: ({board, lines}) => lines && board.isEmpty() ? 20 : lines === 4 ? 3 : 0, towerFrom: 10},
  tspin: {id: 'tspin', weights: {...WEIGHTS, slot: 8},
    clears: option => {
      if (option.lines && option.board.isEmpty()) return 20;
      if (option.spin === 'full') return clearValue(option) * 1.5;
      if (option.spin === 'none' && option.lines === 1) return -2;
      if (option.spin === 'none' && option.lines === 4) return 3;
      return clearValue(option);
    }, towerFrom: 10},
  downstack,
  survive: {...downstack, id: 'survive', weights: {...downstack.weights, tower: -8}, towerFrom: 8},
};

/** The cheap part of the score. The planner adds the T-slot bonus only to survivors. */
export function shapeScore(board, f = features(board), profile = FOCUS.balanced) {
  const w = profile.weights;
  return w.holes * f.holes + w.bumpiness * f.bumpiness + w.height * f.height
    + w.tower * Math.max(0, f.maxHeight - profile.towerFrom);
}

export function boardScore(board) {
  return shapeScore(board) + (tSlot(board) ? WEIGHTS.slot : 0);
}

const SPIN_NAMES = {full: ['T-spin zero', 'T-spin single', 'T-spin double', 'T-spin triple'], mini: ['T-spin mini', 'T-spin mini single', 'T-spin mini double']};
const LINE_NAMES = ['', 'a single', 'a double', 'a triple', 'a tetris'];

export function reasons(before, option, alternatives, focus = 'balanced') {
  const was = features(before);
  const now = features(option.board);
  const others = new Map();
  const chosen = option.board.key();
  for (const move of alternatives) {
    const key = move.board.key();
    if (key !== chosen) others.set(key, move.board);
  }
  const rest = [...others.values()].map(features);
  const height = ['maxHeight', 'leave a higher stack'];
  const holes = ['holes', 'leave more holes'];
  const surface = ['bumpiness', 'leave a rougher surface'];
  const comparisons = focus === 'survive' ? [height, holes, surface] : [holes, height, surface];
  const said = [];
  if (focus === 'survive') {
    if (now.maxHeight < was.maxHeight) said.push(`lowers the stack from ${was.maxHeight} to ${now.maxHeight} rows`);
    else if (now.holes < was.holes) said.push('uncovers a hole');
    else if (now.maxHeight === was.maxHeight) said.push(`keeps the stack at ${now.maxHeight} rows`);
  }
  if (!said.length) {
    if (option.lines && option.board.isEmpty()) said.push('perfect clear');
    else if (option.spin !== 'none') said.push(SPIN_NAMES[option.spin][option.lines]);
    else if (option.lines) said.push('clears ' + LINE_NAMES[option.lines]);
    else if ((focus === 'tspin' || focus === 'balanced') && option.piece !== 'T' && tSlot(option.board)) {
      said.push(tSlot(before) ? 'keeps the T-slot open' : 'builds a T-slot for a T-spin double');
    }
  }
  for (const [metric, effect] of comparisons) {
    const count = rest.filter(shape => shape[metric] > now[metric]).length;
    if (count > rest.length / 2 && count > 1) {
      said.push(`${count} of ${rest.length} other placements ${effect}`);
      break;
    }
  }
  if (!said.length) said.push(rest.length ? `leaves the stack at ${now.maxHeight} rows` : 'the only reachable landing');
  return said;
}
