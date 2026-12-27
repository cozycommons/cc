import {placements, describePath} from './search.js';
import {FOCUS, features, reasons, shapeScore, tSlot} from './evaluate.js';

/**
 * Plan the piece in hand and the next pieces with a beam search. Each step may
 * swap with hold. The best line's steps come back with paths and reasons, so
 * the overlay can number the ghosts and explain each one.
 */
export function plan({board, current, hold = null, queue = [], depth = 5, beam = 24, canHold = true, profile = FOCUS.balanced}) {
  const steps = Math.min(depth, 1 + queue.length);
  const firstMoves = [];
  let frontier = [{board, current, hold, next: 0, value: 0, steps: []}];
  for (let step = 0; step < steps; step++) {
    const grown = [];
    for (const node of frontier) {
      for (const choice of choices(node, queue, canHold || step !== 0)) {
        for (const option of placements(node.board, choice.piece)) {
          if (!step) firstMoves.push(option);
          const shape = features(option.board);
          const risk = profile.id === 'survive' ? 4 * Math.max(0, shape.maxHeight - profile.towerFrom) : 0;
          const value = node.value + profile.clears(option) - risk;
          grown.push({
            board: option.board, current: choice.current, hold: choice.hold, next: choice.next, value,
            score: value + shapeScore(option.board, shape, profile),
            steps: [...node.steps, {piece: choice.piece, useHold: choice.useHold, option, before: node.board}],
          });
        }
      }
    }
    if (!grown.length) break;
    grown.sort((a, b) => b.score - a.score);
    // The T-slot check is a full T search, so it only runs on the best shapes.
    const short = unique(grown).slice(0, beam * 2);
    if (profile.weights.slot) {
      for (const node of short) if (tSlot(node.board)) node.score += profile.weights.slot;
    }
    short.sort((a, b) => b.score - a.score);
    frontier = short.slice(0, beam);
  }
  const best = frontier[0];
  if (!best?.steps.length) return [];
  return best.steps.map(({piece, useHold, option, before}, index) => ({
    piece, useHold,
    cells: option.cells, spin: option.spin, lines: option.lines,
    path: option.path, keys: describePath(option.path),
    reasons: reasons(before, option, index ? placements(before, piece) : firstMoves, profile.id),
  }));
}

function choices(node, queue, canHold) {
  const result = [];
  const after = node.next < queue.length ? queue[node.next] : null;
  if (node.current) result.push({piece: node.current, useHold: false, hold: node.hold, current: after, next: node.next + 1});
  if (!canHold || !node.current) return result;
  if (node.hold && node.hold !== node.current) {
    result.push({piece: node.hold, useHold: true, hold: node.current, current: after, next: node.next + 1});
  } else if (!node.hold && after) {
    // An empty hold takes the current piece and plays the next one now.
    const later = node.next + 1 < queue.length ? queue[node.next + 1] : null;
    result.push({piece: after, useHold: true, hold: node.current, current: later, next: node.next + 2});
  }
  return result;
}

// Several orders reach the same board; keep the best of each.
function unique(nodes) {
  const seen = new Set();
  return nodes.filter(node => {
    const id = node.board.key() + '|' + node.hold + '|' + node.current;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
