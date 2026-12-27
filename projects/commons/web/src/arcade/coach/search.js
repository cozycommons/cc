import {cellsKey, cellsOf, kicks, spawnState} from './srs.js';

// One key press each. DAS moves to the wall; SD holds soft drop to the floor.
// Hard drop ends a path and is not counted, as finesse counts don't count it.
export const ACTIONS = ['L', 'R', 'DL', 'DR', 'CW', 'CCW', 'SD'];

export function shift(board, piece, state, dx, dy) {
  const next = {x: state.x + dx, y: state.y + dy, r: state.r};
  return board.fits(cellsOf(piece, next)) ? next : null;
}

export function slide(board, piece, state, dx, dy) {
  let current = state;
  for (let next = shift(board, piece, current, dx, dy); next; next = shift(board, piece, current, dx, dy)) current = next;
  return current;
}

export function rotate(board, piece, state, dir) {
  const to = (state.r + dir + 4) % 4;
  const tests = kicks(piece, state.r, to);
  for (let i = 0; i < tests.length; i++) {
    const next = {x: state.x + tests[i][0], y: state.y + tests[i][1], r: to};
    if (board.fits(cellsOf(piece, next))) return {state: next, kick: i};
  }
  return null;
}

// Guideline three-corner rule. The two corners the T points at are its front.
const FRONT = [[[-1, 1], [1, 1]], [[1, 1], [1, -1]], [[-1, -1], [1, -1]], [[-1, 1], [-1, -1]]];
export function tSpin(board, state, kick) {
  const cx = state.x + 1, cy = state.y + 1;
  const corner = ([dx, dy]) => board.filled(cx + dx, cy + dy);
  const filled = [[-1, 1], [1, 1], [-1, -1], [1, -1]].filter(corner).length;
  if (filled < 3) return 'none';
  // The fifth kick (the T-spin triple twist) always counts as a full spin.
  return FRONT[state.r].every(corner) || kick === 4 ? 'full' : 'mini';
}

/**
 * Every lock position the piece can reach from its spawn, with the fewest key
 * presses for each. A T resting where a rotation left it keeps that spin.
 */
export function placements(board, piece, start = spawnState(piece)) {
  if (!board.fits(cellsOf(piece, start))) return [];
  const seen = new Set();
  const found = new Map();
  const queue = [{state: start, spin: 'none', path: []}];
  const visit = node => {
    const id = `${node.state.x},${node.state.y},${node.state.r},${node.spin}`;
    if (seen.has(id)) return;
    seen.add(id);
    queue.push(node);
  };
  for (let i = 0; i < queue.length; i++) {
    const {state, spin, path} = queue[i];
    const landed = slide(board, piece, state, 0, -1);
    const kept = landed.y === state.y ? spin : 'none';
    const cells = cellsOf(piece, landed);
    const id = cellsKey(cells) + '|' + kept;
    if (!found.has(id)) {
      const {board: after, lines} = board.place(cells);
      found.set(id, {piece, cells, key: cellsKey(cells), state: landed, path, spin: kept, lines, board: after});
    }
    for (const action of ACTIONS) {
      let next = null, nextSpin = 'none';
      if (action === 'L' || action === 'R') next = shift(board, piece, state, action === 'L' ? -1 : 1, 0);
      else if (action === 'DL' || action === 'DR') {
        next = slide(board, piece, state, action === 'DL' ? -1 : 1, 0);
        if (next.x === state.x) next = null;
      } else if (action === 'SD') {
        next = landed.y === state.y ? null : landed;
      } else {
        const turned = rotate(board, piece, state, action === 'CW' ? 1 : -1);
        if (turned) {
          next = turned.state;
          if (piece === 'T') nextSpin = tSpin(board, next, turned.kick);
        }
      }
      if (next) visit({state: next, spin: nextSpin, path: [...path, action]});
    }
  }
  return [...found.values()];
}

/** Shortest key path to lock exactly these cells, or null when unreachable. */
export function finessePath(board, piece, cells) {
  const key = cellsKey(cells);
  let best = null;
  for (const option of placements(board, piece)) {
    if (option.key === key && (!best || option.path.length < best.path.length)) best = option;
  }
  return best && best.path;
}

/** Extra presses over the shortest path. `pressed` counts what the player used. */
export function finesseFaults(board, piece, cells, pressed) {
  const path = finessePath(board, piece, cells);
  return path ? Math.max(0, pressed - path.length) : null;
}

const NAMES = {L: 'tap left', R: 'tap right', DL: 'DAS left', DR: 'DAS right', CW: 'rotate right', CCW: 'rotate left', SD: 'soft drop'};
export function describePath(path) {
  return path.length ? path.map(action => NAMES[action]).join(', ') + ', hard drop' : 'hard drop';
}
