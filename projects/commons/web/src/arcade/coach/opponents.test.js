// @vitest-environment node
import {expect, it} from 'vitest';
import {Board} from './board.js';
import {battleResult, chooseOpponentMove} from './opponents.js';
import {ACTIONS, tSpin} from './search.js';
import {PIECES, cellsKey, cellsOf, kicks, spawnState} from './srs.js';

const spawn = (piece, board, extra = {}) => ({
  player: 1, facing: 0, solid: 0, incoming: 0, combo: 1,
  piece, board, cells: cellsOf(piece, spawnState(piece)), hold: 'I', next: ['L', 'T', 'I'], ...extra,
});

it('gives all three opponents different moves on the same board and queue', () => {
  const field = ['#########.', '#######.#.', '#.##.##...', '#.##.#....'];
  const moves = ['sprinter', 'architect', 'scrapper']
    .map(id => chooseOpponentMove(id, spawn('L', field), () => 0.9));
  expect(new Set(moves.map(move => move.actions.join(' '))).size).toBe(3);
  expect(moves.every(move => move.actions.at(-1) === 'HD' && !move.mistake)).toBe(true);
});

it('can overshoot one column, then switches to recovery from the actual board', () => {
  const field = ['#########.', '#########.', '.#..#####.', '......#...'];
  const event = spawn('T', field, {combo: 0});
  const clean = chooseOpponentMove('sprinter', event, () => 0.9);
  const miss = chooseOpponentMove('sprinter', event, () => 0.01);
  expect(miss.mistake).toBe(true);
  expect(Math.abs(clean.option.state.x - miss.option.state.x)).toBe(1);

  const after = chooseOpponentMove('sprinter', spawn('L', miss.option.board.toRows()), () => 0.01);
  expect(after).toMatchObject({recovery: true, mistake: false});
});

it('treats solid rows as pressure and only plans a fresh opponent spawn', () => {
  const event = spawn('O', Array(12).fill('##########'), {solid: 12, incoming: 2});
  expect(chooseOpponentMove('scrapper', event, () => 0.9)).toMatchObject({recovery: true});
  expect(chooseOpponentMove('sprinter', {...event, after_hold: true})).toBeNull();
  expect(chooseOpponentMove('sprinter', {...event, player: 0})).toBeNull();
});

it('makes different mistakes at the same random draw', () => {
  const ledge = ['######.###', '.#####.#.#', '.#####.#..', '.#.#.#.#..'];
  const architect = spawn('T', ledge, {incoming: 2, next: ['T', 'O', 'I']});
  const clean = chooseOpponentMove('architect', architect, () => 0.9);
  const waited = chooseOpponentMove('architect', architect, () => 0.01);
  expect(waited.mistake).toBe(true);
  expect(waited.actions).not.toEqual(clean.actions);
  expect(waited.option.lines).toBe(0);

  const combo = ['#.########', '#.########', '#..#.####.', '#....####.'];
  const scrapper = spawn('T', combo, {next: ['T', 'O', 'I']});
  expect(chooseOpponentMove('scrapper', scrapper, () => 0.9).option.lines).toBe(2);
  expect(chooseOpponentMove('scrapper', scrapper, () => 0.01)).toMatchObject({
    mistake: true, option: {lines: 1},
  });
});

it('leaves the gap open for an upcoming I and fills it for an upcoming O', () => {
  const field = ['######....', '##........'];
  const move = next => chooseOpponentMove('sprinter', spawn('O', field, {combo: -1, hold: 'O', next: [next]}), () => 0.9);
  expect(move('I').option.board.toRows()[0]).toBe('######....');
  expect(move('O').option.board.toRows()[0]).toBe('######..##');
});

it('turns a T into a double and accelerates a counter before the queued rows rise', () => {
  const field = ['#####.####', '#####.####', '####...###', '####..####', '#####.####', '......#...', '.....##...'];
  const twist = chooseOpponentMove('architect', spawn('T', field, {combo: -1}), () => 0.9);
  expect(twist.option).toMatchObject({spin: 'full', lines: 2});
  const gap = [...Array(4).fill('#########.'), '...#......'];
  const counter = incoming => chooseOpponentMove('scrapper', spawn('I', gap, {combo: -1, incoming}), () => 0.9);
  expect(counter(3).option.lines).toBe(4);
  expect(counter(3).delay).toBeLessThan(counter(0).delay);
});

it('blocks a rise on a clear, cancels pending rows, then removes solid rows before sending', () => {
  const state = {combo: -1, solid: 3, incoming: 2, b2b: false};
  const clear = lines => ({lines, board: Board.fromRows(['#.........']), spin: 'none'});
  expect(battleResult(clear(0), state)).toMatchObject({solid: 5, incoming: 0, combo: -1});
  expect(battleResult(clear(1), state)).toMatchObject({solid: 3, incoming: 2, combo: 0});
  expect(battleResult(clear(4), state)).toMatchObject({solid: 1, incoming: 0, cancelled: 2, sent: 0, b2b: true});
  expect(battleResult(clear(4), {...state, b2b: true})).toMatchObject({solid: 0, incoming: 0, sent: 1});
});

function seeded(seed) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

function player(id, seed, stats) {
  const deal = seeded(seed);
  return {id, stats, random: seeded(seed ^ 0x9e3779b9), field: new Board(), hold: null, queue: [],
    solid: 0, incoming: 0, combo: -1, b2b: false, at: 0,
    refill() {
      const bag = [...PIECES];
      while (bag.length) this.queue.push(bag.splice(Math.floor(deal() * bag.length), 1)[0]);
    }};
}

function replay(p, move) {
  const {actions, delay, pace, option} = move;
  if (actions.length > 32 || actions.at(-1) !== 'HD' || !Number.isInteger(delay) || delay < 0 || delay > 1400 ||
      !Number.isInteger(pace) || pace < 20 || pace > 110) throw Error('Invalid input envelope');
  let piece = p.queue.shift();
  if (actions[0] === 'HOLD') [piece, p.hold] = [p.hold ?? p.queue.shift(), piece];
  let state = spawnState(piece);
  state.y -= p.solid;
  const fits = s => p.field.fits(cellsOf(piece, s));
  if (!fits(state)) throw Error('Blocked spawn');
  let spin = 'none', ticks = 0;
  for (const [index, key] of actions.entries()) {
    ticks += key === 'SD' ? 8 : key === 'DL' || key === 'DR' ? 4 : 1;
    if (!index && key === 'HOLD') continue;
    if (!ACTIONS.includes(key) && !(key === 'HD' && index === actions.length - 1)) throw Error('Invalid action');
    if (key === 'CW' || key === 'CCW') {
      const r = (state.r + (key === 'CW' ? 1 : 3)) % 4;
      const tests = kicks(piece, state.r, r).map(([x, y]) => ({x: state.x + x, y: state.y + y, r}));
      const kick = tests.findIndex(fits);
      if (kick < 0) throw Error('Blocked rotation');
      state = tests[kick];
      spin = piece === 'T' ? tSpin(p.field, state, kick) : 'none';
    } else {
      const dx = key.endsWith('L') ? -1 : key.endsWith('R') ? 1 : 0;
      const before = state;
      do {
        const target = {...state, x: state.x + dx, y: state.y - Number(!dx)};
        if (!fits(target)) break;
        state = target;
        spin = 'none';
      } while (key.length === 2);
      if (state === before && key !== 'HD') throw Error('Blocked translation');
    }
  }
  if (piece !== option.piece || cellsKey(cellsOf(piece, state)) !== option.key || spin !== option.spin ||
      delay + ticks * pace > 1500) throw Error('Invalid lock or timing');
  return delay + ticks * pace;
}

function schedule(p) {
  if (p.queue.length < 7) p.refill();
  const [piece, ...preview] = p.queue;
  const origin = spawnState(piece);
  origin.y -= p.solid;
  if (p.solid >= 20 || !p.field.fits(cellsOf(piece, origin))) return false;
  const rows = [...Array(p.solid).fill('##########'), ...p.field.toRows()];
  const event = spawn(piece, rows, {hold: p.hold, next: preview.slice(0, 6), combo: p.combo,
    b2b: p.b2b, incoming: p.incoming, solid: p.solid});
  const start = performance.now();
  const move = chooseOpponentMove(p.id, event, p.random);
  p.stats.times.push(performance.now() - start);
  if (!move) throw Error('Missing plan');
  p.at += replay(p, move);
  p.option = move.option;
  return true;
}

function match(a, b) {
  schedule(a);
  schedule(b);
  // Two-minute bouts. If neither side tops out, less outstanding garbage wins.
  for (let lock = 0; lock < 600; lock++) {
    const [p, other] = a.at <= b.at ? [a, b] : [b, a];
    if (p.at > 120000) break;
    const {option, stats} = p;
    if (option.cells.every(([, y]) => y + p.solid >= 20)) return other.id;
    const result = battleResult(option, p);
    stats.locks++;
    stats.tetrises += Number(option.lines === 4);
    stats.spins += Number(option.spin === 'full' && option.lines > 0);
    stats.cancelled += result.cancelled;
    other.stats.received += result.sent;
    other.incoming += result.sent;
    Object.assign(p, result, {field: option.board});
    if (!schedule(p)) return other.id;
  }
  const lead = b.solid + b.incoming - a.solid - a.incoming;
  return lead > 0 ? a.id : lead < 0 ? b.id : null;
}

const stats = () => ({times: [], locks: 0, tetrises: 0, spins: 0, cancelled: 0, received: 0});
const pairings = [['sprinter', 'architect'], ['sprinter', 'scrapper'], ['architect', 'scrapper']];
const rawSeeds = process.env.COACH_MATCH_SEEDS;
const seeds = rawSeeds === undefined ? 1 : Number(rawSeeds);
if (!Number.isInteger(seeds) || seeds < 1) throw Error(`Invalid COACH_MATCH_SEEDS: ${rawSeeds}`);

it.each(pairings)('seeded sparring %s vs %s', {timeout: 1200000}, (a, b) => {
  const totals = {[a]: stats(), [b]: stats()};
  const wins = {[a]: 0, [b]: 0, draw: 0};
  for (let seed = 1; seed <= seeds; seed++) {
    for (const [left, right] of [[a, b], [b, a]]) {
      const winner = match(player(left, seed * 2, totals[left]), player(right, seed * 2 + 1, totals[right]));
      wins[winner ?? 'draw']++;
    }
  }
  if (seeds > 1) console.log(wins);
  for (const [id, s] of Object.entries(totals)) {
    const times = s.times.sort((x, y) => x - y);
    const p95 = times[Math.ceil(times.length * 0.95) - 1];
    if (seeds > 1) console.log(id, {locks: s.locks, plans: times.length, p95, received: s.received,
      tetrisRate: s.tetrises / s.locks, spinRate: s.spins / s.locks,
      cancellation: s.cancelled / Math.max(1, s.received)});
    expect(p95).toBeLessThan(100);
    if (seeds >= 50) {
      const share = (wins[id] + wins.draw / 2) / (2 * seeds);
      expect.soft(share).toBeGreaterThanOrEqual(0.4);
      expect.soft(share).toBeLessThanOrEqual(0.6);
    }
  }
});
