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
export function tSlot(board) {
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

/**
 * Why this placement beats the others for the same piece, from the same
 * features the score uses. Only names a feature where the choice stands out.
 */
export function reasons(before, option, alternatives, focus = 'balanced') {
  const said = [];
  if (option.lines && option.board.isEmpty()) said.push('perfect clear');
  else if (option.spin !== 'none') said.push(SPIN_NAMES[option.spin][option.lines]);
  else if (option.lines) said.push('clears ' + LINE_NAMES[option.lines]);
  const was = features(before);
  const now = features(option.board);
  const rest = alternatives.map(other => features(other.board));
  const share = test => rest.filter(test).length / Math.max(1, rest.length);
  if (now.holes < was.holes) said.push('opens up a covered hole');
  // A tip has to single the choice out, or players learn to skip the tips.
  else if (now.holes === was.holes && share(f => f.holes > was.holes) >= 0.8) said.push('leaves no new hole, unlike most spots');
  if (now.bumpiness <= was.bumpiness && share(f => f.bumpiness > now.bumpiness) >= 0.8) said.push('keeps the surface flat');
  if (was.maxHeight >= 8 && share(f => f.maxHeight > now.maxHeight) >= 0.5) said.push('keeps the stack low');
  if (focus === 'balanced' || focus === 'tspin') {
    const slotBefore = tSlot(before), slotAfter = tSlot(option.board);
    const slotReason = option.piece !== 'T' && slotAfter ?
      slotBefore ? 'keeps the T-slot open' : 'builds a T-slot for a T-spin double' : null;
    if (slotReason) {
      if (focus === 'tspin') said.unshift(slotReason);
      else said.push(slotReason);
    }
  }
  return said.slice(0, 2);
}
