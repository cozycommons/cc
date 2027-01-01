import {Board, HEIGHT, WIDTH} from './board.js';
import {features, tSlot} from './evaluate.js';
import {placements} from './search.js';
import {PIECES, SHAPES, cellsKey, cellsOf, spawnState} from './srs.js';

import {OPPONENTS} from './opponent-roster.js';

function validSpawn(spawn) {
  return spawn?.player === 1 && PIECES.includes(spawn.piece) && (spawn.hold == null || PIECES.includes(spawn.hold)) &&
    Number.isInteger(spawn.solid) && spawn.solid >= 0 && spawn.solid <= 20 &&
    Number.isInteger(spawn.facing) && spawn.facing >= 0 && spawn.facing < 4 &&
    Array.isArray(spawn.board) && spawn.board.length <= 64 &&
    spawn.board.every(row => typeof row === 'string' && row.length === WIDTH && /^[.#]+$/.test(row)) &&
    Array.isArray(spawn.cells) && spawn.cells.length === 4 &&
    spawn.cells.every(cell => Array.isArray(cell) && cell.length === 2 && cell.every(Number.isInteger) &&
      cell[0] >= 0 && cell[0] < WIDTH && cell[1] >= 0 && cell[1] < 40) &&
    Array.isArray(spawn.next) && spawn.next.length <= 6 && spawn.next.every(piece => PIECES.includes(piece)) &&
    Number.isInteger(spawn.combo) && Number.isInteger(spawn.incoming) && spawn.incoming >= 0;
}

function actualStart(event) {
  const facing = event.facing;
  const shape = SHAPES[event.piece][facing];
  const min = (cells, axis) => Math.min(...cells.map(cell => cell[axis]));
  const start = {x: min(event.cells, 0) - min(shape, 0), y: min(event.cells, 1) - min(shape, 1) - event.solid, r: facing};
  const actual = event.cells.map(([x, y]) => [x, y - event.solid]);
  return cellsKey(cellsOf(event.piece, start)) === cellsKey(actual) ? start : null;
}

function attack(option, spawn) {
  const {lines, spin} = option;
  if (!lines) return 0;
  const difficult = lines === 4 || spin !== 'none';
  const chain = [0, 1, 1, 2, 2, 3, 3, 4][Math.min(7, Math.max(0, spawn.combo + 1))];
  const base = spin === 'full' || (spin === 'mini' && lines === 3) ? lines * (spawn.b2b ? 3 : 2) :
    spin === 'mini' && lines === 1 ? (spawn.b2b ? 2 : 1) :
    [0, 0, 1, 2, spawn.b2b && difficult ? 6 : 4][lines];
  return base + chain + (option.board.isEmpty() ? 10 : 0);
}

export function battleResult(option, spawn) {
  const power = attack(option, spawn);
  const cancelled = Math.min(spawn.incoming, power);
  const removed = Math.min(spawn.solid, power - cancelled);
  const pending = spawn.incoming - cancelled;
  return {
    solid: Math.min(20, spawn.solid - removed + (option.lines ? 0 : pending)),
    incoming: option.lines ? pending : 0,
    cancelled, removed, sent: power - cancelled - removed,
    combo: option.lines ? spawn.combo + 1 : -1,
    b2b: option.lines ? option.lines === 4 || option.spin !== 'none' : spawn.b2b,
  };
}

function recovering(shape, spawn, style) {
  return shape.holes >= style.holeLimit || shape.maxHeight + spawn.solid + spawn.incoming >= 14;
}

function measure(option, spawn, style, recovery) {
  const shape = features(option.board);
  const result = battleResult(option, spawn);
  const {solid, incoming, sent, cancelled, removed} = result;
  const top = shape.maxHeight + solid;
  const heights = shape.heights;
  const rimWell = Math.min(4, Math.min(...heights.slice(0, -1)) - heights.at(-1));
  let ledge = 0;
  if (style.spin) for (let x = 1; x < WIDTH - 1; x++) {
    const h = heights[x];
    const left = heights[x - 1], right = heights[x + 1];
    if (Math.min(left, right) === h + 1 && Math.max(left, right) === h + 2) ledge = Math.max(ledge, 1);
    if (!option.board.filled(x - 1, h) || !option.board.filled(x + 1, h)) continue;
    if (option.board.filled(x - 1, h + 1) || option.board.filled(x + 1, h + 1)) continue;
    if (option.board.filled(x - 1, h + 2) || option.board.filled(x + 1, h + 2)) ledge = 3;
  }
  const dead = solid >= 20 || option.cells.every(([, y]) => y + spawn.solid >= 20);
  const basics = (sent + cancelled + removed) * 2 - shape.holes * (recovery ? 12 : 6) - shape.height * 0.21
    - shape.bumpiness * 0.55 - Math.max(0, top - 10) ** 2 * 1.5 - (dead ? 1000 : 0);
  const chains = option.lines ? 1 + Math.max(0, spawn.combo + 1) : 0;
  const stacking = style.tetris * (option.lines === 4 ? 2 : Math.max(0, rimWell) - option.lines * 0.65);
  const twist = option.spin === 'full' ? option.lines * 3 : ledge * (spawn.next.slice(0, 3).includes('T') ? 1 : 0.2);
  const personality = recovery ? option.lines * 2 : stacking + style.spin * twist + style.chain * Math.min(5, chains);
  const defense = (cancelled + removed + Math.min(incoming, 4) * 0.4) * (recovery ? 5 : style.counter);
  return {score: basics + personality + defense, shape, dead, ledge, result};
}

function followUp(move, spawn, style) {
  const usedPreview = move.choice.hold && !spawn.hold;
  const [piece, ...next] = spawn.next.slice(usedPreview ? 1 : 0);
  if (!piece || move.dead) return 0;
  const {result, shape, option} = move;
  const start = spawnState(piece);
  start.y -= result.solid;
  const recovery = recovering(shape, result, style);
  const state = {...result, next};
  let best = -1000;
  for (const reply of placements(option.board, piece, start)) {
    if (playable(reply.path)) best = Math.max(best, measure(reply, state, style, recovery).score);
  }
  return best;
}

function ticks(path) {
  return path.reduce((sum, key) => sum + (key === 'SD' ? 8 : key === 'DL' || key === 'DR' ? 4 : 1), 0);
}

function playable(path, hold = false) {
  const extra = Number(hold) + 1;
  return path.length + extra <= 32 && (ticks(path) + extra) * 20 <= 1350;
}

export function chooseOpponentMove(id, spawn, random = Math.random) {
  if (!Object.hasOwn(OPPONENTS, id) || !validSpawn(spawn)) return null;
  const style = OPPONENTS[id];
  const board = Board.fromRows(spawn.board.slice(spawn.solid, spawn.solid + HEIGHT));
  const start = actualStart(spawn);
  if (!start || spawn.after_hold) return null;
  const before = features(board);
  const recovery = recovering(before, spawn, style);
  const held = spawn.hold ?? spawn.next[0];
  const options = [{piece: spawn.piece, start, hold: false}];
  if (held && held !== spawn.piece) {
    const base = spawnState(spawn.piece), swapped = spawnState(held);
    options.push({piece: held, start: {x: swapped.x + start.x - base.x, y: swapped.y + start.y - base.y, r: 0}, hold: true});
  }
  const reachable = options.flatMap(choice => placements(board, choice.piece, choice.start)
    .filter(option => playable(option.path, choice.hold))
    .map(option => ({choice, option, ...measure(option, spawn, style, recovery)})));
  reachable.sort((a, b) => b.score - a.score);
  const finalists = reachable.slice(0, 3);
  if (!recovery && style.spin) {
    for (const candidate of finalists) if (tSlot(candidate.option.board)) candidate.score += 10;
  }
  for (const move of finalists) move.total = move.score + 0.55 * followUp(move, spawn, style);
  finalists.sort((a, b) => b.total - a.total);
  const best = finalists[0];
  if (!best) return null;

  let picked = best, mistake = false;
  if (!recovery && random() < style.mistake) {
    // No arbitrary bad moves: each personality has a recognizable failure mode.
    const nearby = reachable.filter(move => move !== best && !move.dead && move.score >= best.score - 16);
    const {state} = best.option;
    const slip = id === 'sprinter' ? nearby.find(m => m.choice.hold === best.choice.hold &&
      m.option.state.r === state.r && Math.abs(m.option.state.x - state.x) === 1 && m.option.spin === 'none') :
      id === 'architect' ? nearby.slice(0, 9).find(m => !m.option.lines &&
        ((m.ledge > best.ledge && m.shape.height >= best.shape.height) ||
         (best.option.lines > 0 && tSlot(m.option.board)))) :
      nearby.find(m => m.option.lines === 1 && best.option.lines !== 1);
    if (slip) {picked = slip; mistake = true;}
  }
  const actions = [...(picked.choice.hold ? ['HOLD'] : []), ...picked.option.path, 'HD'];
  const duration = ticks(actions);
  const target = 1000 / style.pps * (1 + style.jitter * (random() * 2 - 1));
  const pace = Math.min(style.pace, Math.floor(1350 / duration));
  const urgent = recovery || (spawn.incoming && picked.option.lines);
  return {actions, delay: Math.round(Math.max(130, target * (urgent ? 0.9 : 1) - duration * pace)),
    pace, recovery, mistake, option: picked.option};
}
