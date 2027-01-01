// A well as one bitmask per row, bottom row first. Boards are immutable.
export const WIDTH = 10;
export const HEIGHT = 40;
const FULL = (1 << WIDTH) - 1;

export class Board {
  constructor(rows = Array.from({ length: HEIGHT }, () => 0)) {
    this.rows = rows;
  }

  /** Rows bottom-up; '.' is empty and any other character is filled. */
  static fromRows(strings) {
    const rows = Array.from({ length: HEIGHT }, () => 0);
    strings.forEach((text, y) => {
      for (let x = 0; x < WIDTH; x++) if (text[x] && text[x] !== '.' && text[x] !== ' ') rows[y] |= 1 << x;
    });
    return new Board(rows);
  }

  /** Walls and floor count as filled, which is what spin and fit checks need. */
  filled(x, y) {
    if (x < 0 || x >= WIDTH || y < 0) return true;
    return y < HEIGHT && ((this.rows[y] >> x) & 1) === 1;
  }

  fits(cells) {
    return cells.every(([x, y]) => x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT && !((this.rows[y] >> x) & 1));
  }

  /** Lock cells and clear full rows. Returns the new board and the cleared count. */
  place(cells) {
    const rows = this.rows.slice();
    for (const [x, y] of cells) rows[y] |= 1 << x;
    const kept = rows.filter(row => row !== FULL);
    const lines = rows.length - kept.length;
    while (kept.length < HEIGHT) kept.push(0);
    return {board: new Board(kept), lines};
  }

  heights() {
    const result = Array.from({ length: WIDTH }, () => 0);
    for (let y = HEIGHT - 1; y >= 0; y--) {
      const row = this.rows[y];
      if (!row) continue;
      for (let x = 0; x < WIDTH; x++) if (!result[x] && (row >> x) & 1) result[x] = y + 1;
    }
    return result;
  }

  isEmpty() {
    return this.rows.every(row => row === 0);
  }

  /** Rows bottom-up, trimmed above the highest filled row. */
  toRows() {
    let top = HEIGHT;
    while (top > 0 && !this.rows[top - 1]) top--;
    return this.rows.slice(0, top).map(row => Array.from({length: WIDTH}, (_, x) => (row >> x) & 1 ? '#' : '.').join(''));
  }

  key() {
    return this.rows.join(',');
  }
}
