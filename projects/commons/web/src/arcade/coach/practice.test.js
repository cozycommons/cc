import {expect, it, vi} from 'vitest';
import {Board} from './board.js';
import {placements} from './search.js';
import {cellsKey, PIECES} from './srs.js';
import {features} from './evaluate.js';
import {practicePlan} from './practice.js';

it('offers numbered ghosts and never suggests holding again after a hold', () => {
  const plan = practicePlan({serial: 1, board: ['######....'], current: 'T',
    hold: 'I', queue: ['J', 'L'], canHold: false});
  expect(plan.ghosts.map(x => x.n)).toEqual([1, 2]);
  expect(plan.ghosts[0].piece).toBe('T');
  expect(plan.hint.hold).toBe(false);
});

it('rejects board positions outside of the Sprint well', () => {
  const result = practicePlan({serial: 2, board: ['...........'], current: 'T',
    hold: null, queue: ['J'], canHold: true});
  expect(result.ghosts).toEqual([]);
});

const snapshot = {serial: 7, current: 'I', board: [], hold: null, queue: ['T', 'I', 'Z', 'O'], canHold: true};

it('preserves the original Balanced profile and does not expose Survival as a setting', () => {
  expect(practicePlan(snapshot)).toEqual(practicePlan({...snapshot, focus: 'balanced'}));
  for (const focus of ['survive', 'x', 'constructor']) {
    expect(practicePlan({...snapshot, focus})).toEqual({serial: 7, ghosts: [], hint: null});
  }
});

it('takes the T-spin double, and preserves the slot when the T is one piece away', () => {
  const board = ['#####.####', '#####.####', '####...###', '####..####', '#####.####', '......#...', '.....##...'];
  const input = {...snapshot, board, focus: 'tspin', canHold: false};
  expect(practicePlan({...input, current: 'T'}).hint).toMatchObject({reason: expect.stringMatching(/^T-spin double\./), danger: false});
  expect(practicePlan({...input, current: 'O'}).hint).toMatchObject({reason: expect.stringMatching(/^Keeps the T-slot open\./)});
});

it('picks a single that opens a covered hole when asked to dig out', () => {
  const board = ['.#########', '####.#####', '.#...###..', '.......#..', '.#.....#..'];
  const input = {...snapshot, board};
  const dig = practicePlan({...input, focus: 'downstack'});
  const balanced = practicePlan(input);
  expect(dig.hint).toMatchObject({piece: 'I', reason: expect.stringMatching(/^Clears a single\./), focus: 'downstack'});
  expect(dig.ghosts[0]).not.toEqual(balanced.ghosts[0]);
  const well = Board.fromRows(board);
  expect(features(well.place(dig.ghosts[0].cells).board).holes).toBeLessThan(features(well).holes);
});

it('overrides a strategic focus under pressure and returns to it when the stack is lower', () => {
  const board = Array(13).fill('#.........');
  const result = practicePlan({...snapshot, board, focus: 'tspin'});
  expect(result.hint).toMatchObject({focus: 'survive', danger: true});
  const after = Board.fromRows(board).place(result.ghosts[0].cells);
  expect(after.lines > 0 || features(after.board).maxHeight <= 13).toBe(true);
  const risky = ['.##.......', '.##.......', '.##.......', '###.......', '#.........',
    '#.........', '#.........', '#.........', '#.........'];
  expect(practicePlan({...snapshot, board: risky, focus: 'clean'}).hint).toMatchObject({focus: 'survive', danger: true});
  expect(practicePlan({...snapshot, focus: 'tspin'}).hint).toMatchObject({focus: 'tspin', danger: false});
});

it('keeps a stack lower instead of preserving a speculative setup', () => {
  const board = ['######....', '##........'];
  const input = {...snapshot, board, queue: ['T', 'O']};
  const balanced = practicePlan(input), clean = practicePlan({...input, focus: 'clean'});
  expect(clean.hint.reason).toMatch(/^Clears a single\./);
  expect(clean.ghosts[0]).not.toEqual(balanced.ghosts[0]);
  const well = Board.fromRows(board);
  expect(features(well.place(clean.ghosts[0].cells).board).maxHeight)
    .toBeLessThan(features(well.place(balanced.ghosts[0].cells).board).maxHeight);
});

it('counts only distinct reachable alternatives and gives immediate survival advice', () => {
  const input = {...snapshot, current: 'O', canHold: false, focus: 'clean'};
  const result = practicePlan({...input, board: ['########..', '########..']});
  expect(result.hint.reason).toBe('Perfect clear. 8 of 8 other placements leave a higher stack.');
  const tower = Array(12).fill('########..');
  const danger = practicePlan({...input, board: tower, focus: 'tspin'});
  expect(danger.hint.reason).toMatch(/^Lowers the stack from 12 to 10 rows\./);
  const after = Board.fromRows(tower).place(danger.ghosts[0].cells);
  expect(practicePlan({...input, board: after.board.toRows(), focus: 'tspin'}).hint)
    .toMatchObject({focus: 'tspin', danger: false});
});

const fields = [
  ['#.........'], ['######....'], ['########..'], ['.###..##..'], ['...#.##...'],
  ['#####.####', '####...###', '....#.....'], ['###..#####', '####..####', '###...####'],
  ['.#########', '.#########', '.#########', '.#########'],
  ['####.#####', '###...####', '####.#####', '......##..'],
  ['##...#####', '###..#####', '###...####', '###..#####'],
  ['###.######', '###..#####', '##...#####', '#.....####'],
  ['#.########', '#.########', '#..#.####.', '#....####.'],
  ['.#########', '####.#####', '.#...###..', '.......#..', '.#.....#..'],
  ['#########.', '#######.#.', '#.##.##...', '#.##.#....'],
  ['#####.####', '#####.####', '####...###', '####..####', '#####.####', '......#...', '.....##...'],
  [...Array(8).fill('###.......'), '.#........'],
  [...Array(8).fill('...#######'), '...###.###', '....#.....'],
  ['.##.......', '.##.......', '.##.......', '###.......', ...Array(5).fill('#.........')],
  ['.#########', '.#########', '#########.', ...Array(8).fill('###.......')],
  [...Array(10).fill('####.#####'), '##......##'],
  Array(12).fill('########..'), Array(13).fill('#.........'), Array(14).fill('#####.####'),
  [...Array(15).fill('####......'), '#.........'], Array(18).fill('#########.'),
];
const boards = fields.flatMap(rows => [rows, rows.map(row => [...row].reverse().join(''))]);

it('reaches both ghosts on 50 distinct wells, including positions immediately after holding', () => {
  expect(new Set(boards.map(rows => rows.join('/'))).size).toBe(50);
  for (const [i, board] of boards.entries()) for (const canHold of [true, false]) {
    const current = PIECES[i % 7], hold = i % 3 ? PIECES[(i + 2) % 7] : null;
    const focus = ['balanced', 'clean', 'downstack', 'tspin'][i % 4];
    const {ghosts, hint} = practicePlan({...snapshot, board, current, hold, canHold, focus});
    expect(ghosts.map(g => g.n)).toEqual([1, 2]);
    expect(hint.reason).toBeTruthy();
    if (board.length >= 12) expect(hint.focus).toBe('survive');
    if (!canHold) expect(hint.hold).toBe(false);
    const queue = snapshot.queue.slice();
    const first = hint.hold ? hold ?? queue.shift() : current;
    expect(ghosts[0].piece).toBe(first);
    const second = queue.shift();
    const reserve = hint.hold ? current : hold ?? queue[0];
    expect([second, reserve]).toContain(ghosts[1].piece);
    let well = Board.fromRows(board);
    for (const ghost of ghosts) {
      const landing = placements(well, ghost.piece).find(move => move.key === cellsKey(ghost.cells));
      expect(landing, 'board ' + i).toBeDefined();
      well = landing.board;
    }
  }
}, 15000);

it('preserves both worker identifiers across refocus and a new piece', async () => {
  const replies = [];
  const worker = {postMessage: reply => replies.push(reply)};
  vi.stubGlobal('self', worker);
  try {
    await import('./practice-worker.js');
    for (const [serial, requestId, focus] of [[7, 1, 'clean'], [7, 2, 'tspin'], [8, 3, 'downstack']]) {
      worker.onmessage({origin: '', source: null, isTrusted: true, data: {...snapshot, serial, requestId, focus}});
    }
    expect(replies.map(r => [r.serial, r.requestId, r.hint.focus])).toEqual([
      [7, 1, 'clean'], [7, 2, 'tspin'], [8, 3, 'downstack'],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
