import {describe, expect, it, vi} from 'vitest';
import {engineWorker} from './coach.fixture.js';
import {advance, createGhostFade, createHintGate, factRows, inferLock, isRank, streakAfter, toPosition} from './coach-rules.js';
import {DRILLS, startPosition} from './drills.js';
import {createPracticeCoach} from './practice-coach.js';
import {createCoachClient} from './wasm-coach.js';

const bags = 'TSZOLJIOITLJSZLOSTZIJJTLSOIZTOZSIL';
const event = ({board, active, hold, hold_available, queue}, serial) =>
  ({serial, board: [...board].reverse(), current: active, hold, queue: queue.slice(0, 5), canHold: hold_available});

function practice(rank, options = {}) {
  const worker = engineWorker(), client = createCoachClient(worker);
  const views = [], ghosts = [];
  const coach = createPracticeCoach({client, rank, ...options, onChange: view => views.push(view),
    showGhosts: (serial, items) => ghosts.push({serial, items})});
  return {coach, client, worker, views, ghosts, view: () => views.at(-1)};
}

/** Plays `count` pieces through spawn events, taking the move at `pick` of the ranked list. */
async function play(game, count, pick) {
  let position = startPosition({board: [], queue: bags}), serial = 0;
  const grades = [];
  game.coach.spawn(event(position, ++serial));
  for (let lock = 1; lock <= count; lock++) {
    const {moves} = await game.client.search({state: position, top: 400}, 'review');
    const {choice} = moves[Math.floor(pick(lock) * (moves.length - 1))].placement;
    const report = await game.client.explainMove({state: position, played: choice, spins: [choice.spin], rank: 'SSU'}, 'review');
    position = advance(position, choice, report.played_line[0].outcome);
    game.coach.clear();
    game.coach.spawn(event(position, ++serial));
    await game.worker.idle();
    grades.push(report.estimated_advantage.grade);
  }
  const spoken = game.views.filter(({hint}, i, all) => hint && hint !== all[i - 1].hint);
  return {grades, spoken};
}

describe('hints during play', () => {
  it.each(['DC', 'SSU'])('speaks at most once in any ten of 25 placements, half of them poor, at %s', async rank => {
    const game = practice(rank);
    const {grades, spoken} = await play(game, 25, lock => (lock % 2 ? 0.6 : 0));
    expect(grades.filter(grade => ['mistake', 'blunder'].includes(grade)).length).toBeGreaterThan(8);
    expect(spoken.length).toBeGreaterThanOrEqual(2);
    spoken.slice(1).forEach(({locks}, i) => expect(locks - spoken[i].locks).toBeGreaterThanOrEqual(10));
    for (const {hint} of spoken) expect(hint).toMatch(/^[^\n]{1,40}$/);
    await game.coach.why();
    await game.coach.review();
    if (rank === 'DC') expect(JSON.stringify([game.views.map(({hint, guide, why}) => [hint, guide, why]),
      game.view().review.map(({report}) => [report.headline, report.bullets, factRows(report)])])).not.toMatch(/t.?spin/i);
  }, 30000);

  it('says nothing while the placements are good, however many there are', async () => {
    expect((await play(practice('SSU'), 12, () => 0)).spoken).toEqual([]);
  }, 15000);

  it('ignores small differences and answers "Why?" without waiting', async () => {
    const gate = createHintGate();
    const report = grade => ({live_hint: 'Dig.', estimated_advantage: {grade}});
    expect(['near_equal', 'inaccuracy'].map(grade => gate.offer(1, report(grade)))).toEqual([null, null]);
    expect([2, 3, 11, 12].map(lock => gate.offer(lock, report('blunder')))).toEqual(['Dig.', null, null, 'Dig.']);
    const game = practice('BA');
    await play(game, 2, () => 0.9);
    for (let i = 0; i < 2; i++) {
      await game.coach.why();
      expect(game.view().why[0]).toMatch(/\w+ .*\.$/);
    }
  });
});

describe('what the page works out from two spawns', () => {
  it('finds each lock, also after a hold, and starts over on a new game', async () => {
    const game = practice('BA');
    const spawn = (serial, board, current, hold, queue, canHold = true) => game.coach.spawn({serial, board, current, hold, queue, canHold});
    spawn(1, [], 'T', null, ['O', 'I', 'S']);
    spawn(2, [], 'O', 'T', ['I', 'S'], false);
    expect(game.view().locks).toBe(0);
    spawn(3, ['.##.......', '.##.......'], 'I', 'T', ['S', 'Z']);
    expect(game.view().locks).toBe(1);
    await game.worker.idle();
    spawn(4, [], 'L', null, ['O', 'I']);
    expect(game.view().locks).toBe(0);
  });

  it('does not credit a T dropped against the wall with a spin or a back-to-back chain', () => {
    const spawn = {board: ['#########.', '########..'], current: 'T', hold: null, queue: ['I'], canHold: true};
    const lock = inferLock(toPosition(spawn), toPosition({...spawn, board: ['.........#'], current: 'I', queue: []}));
    expect(lock).toMatchObject({played: {rotation: 'west', x: 9, y: 1}, spins: ['none', 'mini', 'full'], lines: 2});
    expect(streakAfter({combo: -1, b2b: 3}, {lines: lock.lines, spin: lock.spins[0]})).toEqual({combo: 0, b2b: 0});
  });

  it('drops a hint that was worded for another rank', async () => {
    const game = practice('SSU');
    const spawn = {hold: null, canHold: true, board: ['####.#####', '###...####', '####......']};
    const missed = [spawn.board[0], spawn.board[1], '####..###.', '.......#..'];
    game.coach.spawn({...spawn, serial: 1, current: 'T', queue: ['S', 'Z', 'O']});
    game.coach.spawn({...spawn, serial: 2, board: missed, current: 'S', queue: ['Z', 'O']});
    game.coach.setRank('DC');
    await game.worker.idle();
    expect(game.view()).toMatchObject({locks: 1, hint: null});
    expect(game.worker.replies.some(({ok}) => ok?.live_hint)).toBe(true);
  });

  it('counts a T in a slot as spun and refuses broken events', () => {
    const board = ['####.#####', '###...####', '####......'];
    const spawn = {board, current: 'T', hold: null, queue: ['I'], canHold: true};
    const after = {...spawn, board: ['####......'], current: 'I', queue: []};
    expect(inferLock(toPosition(spawn), toPosition(after))).toEqual(
      {played: {hold: false, piece: 'T', rotation: 'south', x: 4, y: 1}, spins: ['full', 'mini', 'none'], lines: 2});
    expect(inferLock(toPosition(spawn), toPosition({...after, board: []}))).toBeNull();
    for (const broken of [{board: ['...........']}, {current: 'x'}, {hold: undefined}, {queue: null}, {canHold: 1}]) {
      expect(toPosition({...spawn, ...broken})).toBeNull();
    }
    expect(['DC', 'BA', 'S', 'SSU', 'constructor', null].map(isRank)).toEqual([true, true, true, true, false, false]);
  });
});

describe('ghosts', () => {
  const report = about_equal => ({estimated_advantage: {about_equal}});
  it('fade with each good placement, return after a miss, and stay away in a test', () => {
    const fade = createGhostFade();
    const seen = [fade.opacity(false)];
    for (const good of [true, true, true, true, false]) {
      fade.record(report(good));
      seen.push(fade.opacity(false));
      expect(fade.opacity(true)).toBe(0);
    }
    expect(seen).toEqual([0.75, 0.45, 0.2, 0, 0, 0.75]);
  });

  it('mark two legal placements in the movie and disappear in test mode', async () => {
    const {coach, worker, ghosts, view} = practice('BA');
    coach.spawn(event(startPosition(DRILLS[0]), 7));
    await worker.idle();
    expect(ghosts).toEqual([{serial: 7, items: [expect.objectContaining({kind: 'ghost', n: 1}), expect.objectContaining({n: 2})]}]);
    expect(view().guide).toMatch(/lace [A-Z] on ghost 1\.$/);
    coach.setUnaided(true);
    await worker.idle();
    expect(ghosts.at(-1)).toEqual({serial: 7, items: []});
    expect(view().guide).toBeNull();
  });
});

it('reviews the costly moves of a game with the deep search and replayed facts', async () => {
  const game = practice('BA');
  await play(game, 10, lock => (lock === 6 ? 1 : 0));
  await game.coach.review();
  const {review, reviewing} = game.view();
  expect(reviewing).toBe(false);
  expect(review[0].number).toBe(6);
  const {report, played} = review[0];
  expect(report.estimated_advantage).toMatchObject({about_equal: false, horizon: expect.toSatisfy(n => n >= 5)});
  expect(report.played_line[0].choice).toMatchObject(played);
  expect(report.best_line[0].choice).not.toEqual(report.played_line[0].choice);
  const rows = factRows(report);
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(row.delta).toBe(row.played - row.best);
}, 15000);

it('survives a move the engine refuses and says when the worker is gone', async () => {
  const explainMove = vi.fn().mockRejectedValueOnce(Object.assign(new Error(), {code: 'IllegalMove'}))
    .mockRejectedValue(Object.assign(new Error(), {code: 'Unavailable'}));
  const views = [];
  const coach = createPracticeCoach({rank: 'S', showGhosts() {}, onChange: view => views.push(view),
    client: {explainMove, search: async () => ({moves: []}), close() {}}});
  const spawn = {board: [], current: 'O', hold: null, queue: ['I'], canHold: true};
  coach.spawn({...spawn, serial: 1});
  coach.spawn({...spawn, serial: 2, board: ['##........', '##........'], current: 'I', queue: []});
  await vi.waitFor(() => expect(explainMove).toHaveBeenCalledOnce());
  expect(views.at(-1).unavailable).toBe(false);
  await coach.review();
  expect(views.at(-1)).toMatchObject({unavailable: true, reviewing: false});
});

describe('drills', () => {
  const client = createCoachClient(engineWorker());
  it('cover every rank', () => {
    expect(['DC', 'BA', 'S', 'SSU'].map(rank => DRILLS.filter(drill => drill.rank === rank).length)).toEqual([2, 2, 2, 2]);
  });

  it.each(DRILLS.map(drill => [drill.id, drill]))('%s can be played to the end and teaches its topic', async (_, drill) => {
    let position = startPosition(drill);
    const {moves} = await client.search({state: position, top: 400});
    const topics = new Set();
    for (const {placement: {choice}} of moves) {
      const {headline} = await client.explainMove({state: position, played: choice, spins: [choice.spin], rank: drill.rank});
      topics.add(headline.topic);
      if (headline.topic === drill.topic) break;
    }
    expect([...topics]).toContain(drill.topic);
    let placed = 0;
    while (position.active) {
      const {moves: [{placement: {choice}}]} = await client.search({state: position, top: 1});
      const report = await client.explainMove({state: position, played: choice, spins: [choice.spin], rank: drill.rank});
      expect(report.estimated_advantage.about_equal).toBe(true);
      expect(report.proven_facts.find(({kind}) => kind === 'topped_out').played).toBe(0);
      const {outcome} = report.played_line[0];
      position = advance(position, choice, outcome);
      expect(position.garbage_rows).toBe(report.proven_facts.find(({kind}) => kind === 'garbage_rows').played);
      placed += 1;
    }
    expect(placed).toBeGreaterThanOrEqual(drill.queue.length - 1);
  }, 20000);
});
