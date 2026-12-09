// Guideline SRS pieces and kicks. Coordinates: x 0 is the left column, y 0 the
// bottom row, y grows upward. A piece is a box origin plus cells inside the box.

export const PIECES = ['I', 'O', 'T', 'S', 'Z', 'J', 'L'];
export const ROTATIONS = ['0', 'R', '2', 'L'];

// Spawn state (rotation 0) cells inside each piece's box, y up.
const SPAWN_CELLS = {
  I: [[0, 2], [1, 2], [2, 2], [3, 2]],
  O: [[1, 2], [2, 2], [1, 1], [2, 1]],
  T: [[0, 1], [1, 1], [2, 1], [1, 2]],
  S: [[0, 1], [1, 1], [1, 2], [2, 2]],
  Z: [[0, 2], [1, 2], [1, 1], [2, 1]],
  J: [[0, 2], [0, 1], [1, 1], [2, 1]],
  L: [[2, 2], [0, 1], [1, 1], [2, 1]],
};
const BOX = {I: 4, O: 4, T: 3, S: 3, Z: 3, J: 3, L: 3};

// Clockwise turn inside an n-by-n box: (x, y) -> (y, n - 1 - x).
const turn = (cells, n) => cells.map(([x, y]) => [y, n - 1 - x]);

/** SHAPES[piece][rotation] lists the four cells inside the box. */
export const SHAPES = Object.fromEntries(PIECES.map(piece => {
  const states = [SPAWN_CELLS[piece]];
  for (let r = 1; r < 4; r++) states.push(piece === 'O' ? SPAWN_CELLS.O : turn(states[r - 1], BOX[piece]));
  return [piece, states];
}));

// Kick offsets from the guideline tables, y up, tried in order. Key: from + to.
const JLSTZ = {
  '0R': [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]],
  'R0': [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]],
  'R2': [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]],
  '2R': [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]],
  '2L': [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]],
  'L2': [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]],
  'L0': [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]],
  '0L': [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]],
};
const I_KICKS = {
  '0R': [[0, 0], [-2, 0], [1, 0], [-2, -1], [1, 2]],
  'R0': [[0, 0], [2, 0], [-1, 0], [2, 1], [-1, -2]],
  'R2': [[0, 0], [-1, 0], [2, 0], [-1, 2], [2, -1]],
  '2R': [[0, 0], [1, 0], [-2, 0], [1, -2], [-2, 1]],
  '2L': [[0, 0], [2, 0], [-1, 0], [2, 1], [-1, -2]],
  'L2': [[0, 0], [-2, 0], [1, 0], [-2, -1], [1, 2]],
  'L0': [[0, 0], [1, 0], [-2, 0], [1, -2], [-2, 1]],
  '0L': [[0, 0], [-1, 0], [2, 0], [-1, 2], [2, -1]],
};

export function kicks(piece, from, to) {
  if (piece === 'O') return [[0, 0]];
  return (piece === 'I' ? I_KICKS : JLSTZ)[ROTATIONS[from] + ROTATIONS[to]];
}

/** Guideline spawn: box left edge at column 3, flat side on row 21 (y 20) of a 10-wide well. */
export function spawnState(piece, width = 10) {
  return {x: Math.floor((width - BOX[piece]) / 2), y: piece === 'I' ? 18 : 19, r: 0};
}

export function cellsOf(piece, {x, y, r}) {
  return SHAPES[piece][r].map(([cx, cy]) => [x + cx, y + cy]);
}

/** Canonical key for a set of cells, independent of how the piece got there. */
export const cellsKey = cells => cells.map(([x, y]) => x + ',' + y).sort().join(' ');
