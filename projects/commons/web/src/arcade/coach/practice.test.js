// @vitest-environment node
import {describe, expect, it, vi} from 'vitest';
import {engineWorker, loadBytes} from './coach.fixture.js';
import {costOf, createGhostFade, createHintGate, factRows, friendsStatus, inferLock, isRank, leagueStatus, lockFacts, streakAfter, toPosition} from './coach-rules.js';
import {DRILLS, rulesOf, startPosition} from './drills.js';
import {createPracticeCoach} from './practice-coach.js';
import {firstStop} from './review.js';
import {createCoachClient, createWasmCoach} from './wasm-coach.js';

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
    const {choice, path} = moves[Math.floor(pick(lock) * (moves.length - 1))].placement;
    const report = await game.client.explainMove({state: position, played: choice, spins: [choice.spin], rank: 'SSU'}, 'review');
    ({position} = (await game.client.play({state: position, inputs: path})).lock);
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
      game.view().review.filter(({report}) => !report.estimated_advantage.about_equal)
        .map(({report}) => [report.headline, report.bullets, factRows(report)])])).not.toMatch(/t.?spin/i);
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

  it('shows two ghosts on an empty opening and hides both in Test mode', async () => {
    const {coach, worker, ghosts, view} = practice('BA');
    coach.spawn(event(startPosition({board: [], queue: 'OISTZJ'}), 7));
    await worker.idle();
    expect(ghosts).toEqual([{serial: 7, items: [expect.objectContaining({kind: 'ghost', n: 1}), expect.objectContaining({n: 2})]}]);
    expect(view().guide).toMatch(/lace [A-Z] on ghost 1\.$/);
    coach.setUnaided(true);
    await worker.idle();
    expect(ghosts.at(-1)).toEqual({serial: 7, items: []});
    expect(view().guide).toBeNull();
  });

  const square = {piece: 'O', rotation: 'north', x: 8, y: 0, hold: false};
  const upright = {piece: 'I', rotation: 'east', x: 9, y: 2, hold: false};
  const single = {board: ['########..'], queue: 'OISTZJ'};
  const plan = (...line) => ({moves: [{line}]});

  it('previews the move after a single, then draws both ghosts on the new stack', async () => {
    const {coach, client, worker, ghosts, view} = practice('BA');
    const next = {...upright, x: 0};
    vi.spyOn(client, 'search').mockResolvedValueOnce(plan(square, next))
      .mockResolvedValueOnce(plan(next, {piece: 'S', rotation: 'north', x: 3, y: 0, hold: false}));
    coach.spawn(event(startPosition(single), 1));
    await worker.idle();
    expect(ghosts).toEqual([{serial: 1, items: [{kind: 'ghost', n: 1, piece: 'O', cells: [[8, 1], [9, 1], [8, 0], [9, 0]]}]}]);
    expect(view().guide).toBe('Place O on ghost 1. Next, place I in column 1.');
    coach.spawn(event(startPosition({board: ['........##'], queue: 'ISTZJL'}), 2));
    expect(view().guide).toBeNull();
    await worker.idle();
    expect(ghosts.at(-1)).toEqual({serial: 2, items: [
      expect.objectContaining({n: 1, piece: 'I'}), expect.objectContaining({n: 2, piece: 'S'}),
    ]});
    expect(view().guide).toBe('Place I on ghost 1.');
  });

  it('shows both Hold instructions for a Quad and hides the preview in Test mode', async () => {
    const {coach, client, worker, ghosts, view} = practice('BA');
    vi.spyOn(client, 'search').mockResolvedValue(plan({...upright, hold: true}, {...square, x: 0, hold: true}));
    coach.spawn(event(startPosition({board: Array(4).fill('#########.'), queue: 'OISTZJ'}), 3));
    await worker.idle();
    expect(ghosts).toEqual([{serial: 3, items: [expect.objectContaining({n: 1, piece: 'I'})]}]);
    expect(view().guide).toBe('Hold, then place I on ghost 1. Next, hold and place O in columns 1 to 2.');
    coach.setUnaided(true);
    expect(ghosts.at(-1)).toEqual({serial: 3, items: []});
    expect(view().guide).toBeNull();
  });

  it('previews a perfect clear follow-up even when its cells fit the old board', async () => {
    const {coach, client, worker, ghosts, view} = practice('BA');
    vi.spyOn(client, 'search').mockResolvedValue(plan({piece: 'I', rotation: 'north', x: 7, y: 0, hold: false}, square));
    coach.spawn(event(startPosition({board: ['######....'], queue: 'IOSTZJ'}), 4));
    await worker.idle();
    expect(ghosts).toEqual([{serial: 4, items: [expect.objectContaining({n: 1, piece: 'I'})]}]);
    expect(view().guide).toBe('Place I on ghost 1. Next, place O in columns 9 to 10.');
  });

  it('ignores a late line-clear plan after a newer spawn', async () => {
    const {coach, client, worker, ghosts, view} = practice('BA');
    const late = Promise.withResolvers();
    vi.spyOn(client, 'search').mockReturnValueOnce(late.promise);
    coach.spawn(event(startPosition(single), 5));
    coach.spawn(event(startPosition({board: [], queue: 'OISTZJ'}), 6));
    await worker.idle();
    const current = view();
    late.resolve(plan(square, {...upright, x: 0}));
    await worker.idle();
    expect(ghosts.map(({serial}) => serial)).toEqual([6]);
    expect(view()).toBe(current);
  });
});

it('reviews a game in order, with the deep search and replayed facts for its costly moves', async () => {
  const game = practice('BA');
  await play(game, 10, lock => (lock === 6 ? 1 : 0));
  await game.coach.review();
  const {review, reviewing} = game.view();
  expect(reviewing).toBe(false);
  expect(review.map(({number}) => number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(firstStop(review)).toBe(5);
  const {report, played} = review[5];
  expect(report.estimated_advantage).toMatchObject({about_equal: false, horizon: expect.toSatisfy(n => n >= 5)});
  expect(report.played_line[0].choice).toMatchObject(played);
  expect(report.best_line[0].choice).not.toEqual(report.played_line[0].choice);
  const rows = factRows(report);
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(row.delta).toBe(row.played - row.best);
}, 15000);

describe('answers that come late', () => {
  const failure = code => Object.assign(new Error(code), {code});
  const verdict = (rank, text = 'Poor.') => ({rank, live_hint: 'Dig.', headline: {text}, bullets: [],
    estimated_advantage: {grade: 'blunder', about_equal: false, score_delta: 900}});

  /** A game against a scripted client. `lock` drops one more O beside or on top of the last ones. */
  function scripted(rank, client) {
    const views = [];
    const coach = createPracticeCoach({rank, showGhosts() {}, onChange: view => views.push(view),
      client: {search: async () => ({moves: []}), close() {}, ...client}});
    let locks = 0;
    const spawn = () => {
      const rows = Array.from({length: 2 * Math.ceil(locks / 4)}, (_, y) =>
        '##'.repeat(Math.min(4, locks - 4 * Math.floor(y / 2))).padEnd(10, '.'));
      coach.spawn({serial: locks + 1, board: rows, current: 'O', hold: null, queue: Array(5).fill('O'), canHold: true});
    };
    const settle = () => new Promise(done => setTimeout(done));
    spawn();
    return {coach, views, view: () => views.at(-1), settle, async lock() {locks += 1; spawn(); await settle();}};
  }

  it('answers "Why?" also when the rank changed meanwhile or the engine cannot tell', async () => {
    const waiting = [];
    let ask = async ({rank}) => verdict(rank);
    const game = scripted('S', {explainMove: request => ask(request)});
    await game.lock();
    ask = ({rank}) => new Promise((resolve, reject) => waiting.push({rank, resolve: () => resolve(verdict(rank, `For ${rank}.`)), reject}));
    const answer = game.coach.why();
    game.coach.setRank('DC');
    waiting[0].resolve();
    await game.settle();
    expect(waiting.map(({rank}) => rank)).toEqual(['S', 'DC']);
    waiting[1].resolve();
    await answer;
    expect(game.view().why).toEqual(['For DC.']);
    for (const [code, why] of [['IllegalMove', ['The coach cannot judge this piece.']], ['Superseded', null]]) {
      game.coach.setRank('DC');
      const refused = game.coach.why();
      waiting.at(-1).reject(failure(code));
      await refused;
      expect(game.view()).toMatchObject({why, unavailable: false});
    }
  });

  it('counts the ten locks from when a delayed hint was shown', async () => {
    let answerFirst;
    const explainMove = vi.fn(async ({rank}) => verdict(rank))
      .mockImplementationOnce(({rank}) => new Promise(done => {answerFirst = () => done(verdict(rank));}));
    const game = scripted('BA', {explainMove});
    await game.lock();
    // The second judgment is still out when the first one lands.
    explainMove.mockImplementationOnce(() => new Promise(() => {}));
    await game.lock();
    expect(game.view().hint).toBeNull();
    answerFirst();
    await game.settle();
    for (let lock = 3; lock <= 12; lock++) await game.lock();
    expect(game.view().locks).toBe(12);
    const shown = game.views.filter(({hint}, i, all) => hint && !all[i - 1]?.hint).map(({locks}) => locks);
    expect(shown).toEqual([2, 12]);
  });

  it('starts a review over when the rank changes before it ends', async () => {
    const deep = [];
    const explainMove = vi.fn(({rank, preset}) => preset !== 'deep' ? Promise.resolve(verdict(rank)) :
      new Promise(done => deep.push({rank, answer: text => done(verdict(rank, text))})));
    const game = scripted('S', {explainMove});
    await game.lock();
    game.coach.review();
    await vi.waitFor(() => expect(deep).toHaveLength(1));
    game.coach.setRank('DC');
    await game.settle();
    deep[0].answer('This is a T-Spin Double.');
    await game.settle();
    expect(game.view()).toMatchObject({reviewing: true, review: null});
    expect(deep.map(({rank}) => rank)).toEqual(['S', 'DC']);
    deep[1].answer('This buries a hole.');
    await game.settle();
    expect(game.view().reviewing).toBe(false);
    expect(game.view().review.map(({report}) => [report.rank, report.headline.text])).toEqual([['DC', 'This buries a hole.']]);
    expect(JSON.stringify(game.views)).not.toMatch(/t.?spin/i);
  });

  it('rewords the costly moves that the deep search skips when the rank changes', async () => {
    const asked = [];
    const explainMove = vi.fn(async ({rank, preset}) => {
      asked.push([rank, preset ?? 'live']);
      return verdict(rank);
    });
    const game = scripted('S', {explainMove});
    for (let lock = 1; lock <= 7; lock++) await game.lock();
    asked.length = 0;
    await game.coach.review();
    expect(asked).toEqual(Array(5).fill(['S', 'deep']));
    asked.length = 0;
    game.coach.setRank('DC');
    await vi.waitFor(() => expect(game.view().review).toHaveLength(7));
    expect(asked).toEqual([...Array(5).fill(['DC', 'deep']), ['DC', 'live'], ['DC', 'live']]);
    expect(game.view().review.map(({number, report}) => [number, report.rank])).toEqual([1, 2, 3, 4, 5, 6, 7].map(n => [n, 'DC']));
  });

  it('keeps the first judgment of a costly move if the deep search refuses it', async () => {
    const game = scripted('S', {explainMove: async ({rank, preset}) => {
      if (preset === 'deep') throw failure('IllegalMove');
      return verdict(rank, 'Poor, seen live.');
    }});
    await game.lock();
    await game.coach.review();
    expect(game.view().review.map(({report}) => report.headline.text)).toEqual(['Poor, seen live.']);
  });

  it('forgets a review when a new game starts, also after a spawn it could not read', async () => {
    const fresh = {serial: 9, board: [], current: 'T', hold: null, queue: ['I'], canHold: true};
    for (const broken of [false, true]) {
      const game = scripted('S', {explainMove: async ({rank}) => verdict(rank)});
      await game.lock();
      await game.coach.review();
      expect(game.view().review).toHaveLength(1);
      if (broken) game.coach.spawn({...fresh, board: null});
      game.coach.spawn(fresh);
      expect(game.view()).toMatchObject({review: null, reviewing: false, locks: 0});
    }
  });

  it('forgets a review that a new game interrupts', async () => {
    const deep = [];
    const game = scripted('S', {explainMove: ({rank, preset}) => preset !== 'deep' ? Promise.resolve(verdict(rank)) :
      new Promise(done => deep.push(() => done(verdict(rank))))});
    await game.lock();
    game.coach.review();
    await vi.waitFor(() => expect(deep).toHaveLength(1));
    game.coach.spawn({serial: 9, board: [], current: 'T', hold: null, queue: ['I'], canHold: true});
    deep[0]();
    await game.settle();
    expect(game.view()).toMatchObject({review: null, reviewing: false, locks: 0});
  });

  it('says nothing more once it is closed, so the next game starts clean', async () => {
    let fail;
    const game = scripted('S', {close: () => fail(failure('Closed')), explainMove: ({rank, preset}) =>
      preset !== 'deep' ? Promise.resolve(verdict(rank)) : new Promise((_, reject) => {fail = reject;})});
    await game.lock();
    game.coach.review();
    await vi.waitFor(() => expect(fail).toBeDefined());
    const {length} = game.views;
    game.coach.close();
    await game.settle();
    expect(game.views).toHaveLength(length);
  });

  it('starts that review over even if a live judgment failed meanwhile', async () => {
    const deep = [];
    const explainMove = vi.fn(async ({rank, preset}) => {
      if (preset === 'deep') return new Promise(done => deep.push({rank, answer: text => done(verdict(rank, text))}));
      return verdict(rank);
    });
    const game = scripted('S', {explainMove});
    await game.lock();
    game.coach.review();
    await vi.waitFor(() => expect(deep).toHaveLength(1));
    explainMove.mockRejectedValueOnce(failure('Unavailable'));
    await game.lock();
    expect(game.view()).toMatchObject({unavailable: true, reviewing: true});
    game.coach.setRank('DC');
    deep[0].answer('This is a T-Spin Double.');
    await vi.waitFor(() => expect(deep.length).toBeGreaterThan(1));
    expect(JSON.stringify(game.views)).not.toMatch(/t.?spin/i);
  });

  it('gives back the last finished review when the worker dies in a review that replaced a running one', async () => {
    const deep = [];
    let hold = false;
    const game = scripted('S', {explainMove: ({rank, preset}) => preset !== 'deep' || !hold ? Promise.resolve(verdict(rank)) :
      new Promise((_, reject) => deep.push(reject))});
    await game.lock();
    await game.coach.review();
    const {review} = game.view();
    expect(review).toHaveLength(1);
    hold = true;
    // The player asks again, and the end of the game asks once more before that is done.
    const running = [game.coach.review(), game.coach.review()];
    expect(game.view()).toMatchObject({reviewing: true, review: null});
    for (const reject of deep) reject(failure('Unavailable'));
    await Promise.all(running);
    expect(deep).toHaveLength(2);
    expect(game.view()).toMatchObject({unavailable: true, reviewing: false});
    expect(game.view().review).toBe(review);
  });

  it('never gives back the review of another game', async () => {
    let gone = false;
    const game = scripted('S', {explainMove: async ({rank}) => {
      if (gone) throw failure('Unavailable');
      return verdict(rank);
    }});
    await game.lock();
    await game.coach.review();
    expect(game.view().review).toHaveLength(1);
    gone = true;
    const fresh = {board: [], hold: null, canHold: true};
    game.coach.spawn({...fresh, serial: 8, current: 'T', queue: ['O', 'I']});
    game.coach.spawn({...fresh, serial: 9, current: 'O', queue: ['I']});
    game.coach.spawn({...fresh, serial: 10, board: ['##........', '##........'], current: 'I', queue: []});
    await game.coach.review();
    expect(game.view()).toMatchObject({unavailable: true, reviewing: false, locks: 1, review: null});
  });

  it('still uses the judgment of the last piece when a review starts before it lands', async () => {
    const live = [];
    const game = scripted('S', {explainMove: ({rank}, lane) => lane !== 'live' ? Promise.resolve(verdict(rank)) :
      new Promise(done => live.push(() => done(verdict(rank))))});
    await game.lock();
    await game.coach.review();
    live[0]();
    await game.settle();
    expect(game.view()).toMatchObject({hint: 'Dig.', review: [expect.anything()]});
  });

  it('keeps a live judgment that lands before a replaced review gives up on the same piece', async () => {
    const asked = {live: [], review: []};
    const game = scripted('S', {explainMove: ({rank, preset}, lane) => preset === 'deep' ? Promise.resolve(verdict(rank)) :
      new Promise((resolve, reject) => asked[lane].push({answer: () => resolve(verdict(rank)), replace: () => reject(failure('Superseded'))}))});
    await game.lock();
    game.coach.review();
    await game.lock();
    await game.lock();
    asked.review[0].answer();
    await game.settle();
    // The first review waits for the second piece, whose live judgment lands first.
    asked.live[1].answer();
    await game.settle();
    const second = game.coach.review();
    asked.review[1].replace();
    await game.settle();
    asked.review[2].answer();
    await second;
    expect(game.view().review.map(({number}) => number)).toEqual([1, 2, 3]);
  });

  it('is available again once the engine refuses a move, because it had to run for that', async () => {
    const explainMove = vi.fn().mockRejectedValue(failure('IllegalMove'));
    for (const [ask, change] of [['why', {why: ['The coach cannot judge this piece.']}], ['review', {review: []}]]) {
      explainMove.mockRejectedValueOnce(failure('Unavailable'));
      const game = scripted('S', {explainMove});
      await game.lock();
      expect(game.view().unavailable).toBe(true);
      await game.coach[ask]();
      expect(game.view()).toMatchObject({unavailable: false, ...change});
    }
  });

  it.each(['why', 'review'])('does not count an engine failure during %s as recovery', async ask => {
    const explainMove = vi.fn().mockRejectedValueOnce(failure('Unavailable')).mockRejectedValue(failure('EngineFailure'));
    const game = scripted('S', {explainMove});
    await game.lock();
    await game.coach[ask]();
    expect(explainMove).toHaveBeenCalledTimes(2);
    expect(game.view().unavailable).toBe(true);
  });

  it('is available again once the engine answers', async () => {
    const {moves} = await createCoachClient(engineWorker()).search({state: startPosition({board: [], queue: 'OOOOOO'}), top: 1});
    const search = vi.fn(async () => ({moves})).mockRejectedValueOnce(failure('Unavailable'));
    const explainMove = vi.fn(async ({rank}) => verdict(rank)).mockRejectedValueOnce(failure('Unavailable'));
    const game = scripted('BA', {search, explainMove});
    await game.settle();
    expect(game.view().unavailable).toBe(true);
    game.coach.setUnaided(false);
    await game.settle();
    expect(game.view()).toMatchObject({unavailable: false, guide: expect.stringMatching(/on ghost 1\.$/)});
    search.mockRejectedValue(failure('Superseded'));
    await game.lock();
    expect(game.view().unavailable).toBe(true);
    await game.lock();
    expect(game.view()).toMatchObject({unavailable: false, hint: 'Dig.'});
    explainMove.mockRejectedValueOnce(failure('Unavailable'));
    await game.coach.why();
    expect(game.view().unavailable).toBe(true);
    await game.coach.review();
    expect(game.view()).toMatchObject({unavailable: false, review: [expect.anything(), expect.anything()]});
  });
});

describe('a worker that crashed', () => {
  const opening = {board: [], current: 'O', hold: null, queue: ['I', 'T'], canHold: true};
  const second = {...opening, serial: 2, board: ['##........', '##........'], current: 'I', queue: ['T']};
  /** One lock into a game with the real engine, whose worker then dies. `workers` lists every one started. */
  async function crashed(reconnect) {
    const workers = [], views = [];
    const connect = () => {
      workers.push(Object.assign(engineWorker(), {terminate: vi.fn()}));
      return createCoachClient(workers.at(-1));
    };
    const coach = createPracticeCoach({client: connect(), reconnect: reconnect ?? connect, rank: 'BA',
      showGhosts() {}, onChange: view => views.push(view)});
    coach.spawn({...opening, serial: 1});
    coach.spawn(second);
    await workers[0].idle();
    workers[0].onerror();
    return {coach, workers, views, view: () => views.at(-1)};
  }

  it.each(['why', 'review'])('is replaced when the player asks for %s', async ask => {
    const {coach, workers, view} = await crashed();
    coach.spawn({...second, serial: 3});
    expect(view().unavailable).toBe(true);
    // Play goes on, but no piece starts a worker by itself.
    expect(workers).toHaveLength(1);
    await coach[ask]();
    expect(workers).toHaveLength(2);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(view()).toMatchObject({unavailable: false, reviewing: false,
      ...(ask === 'why' ? {why: expect.any(Array)} : {review: [expect.objectContaining({number: 1})]})});
    if (ask === 'review') expect(workers[1].replies).toEqual([{id: 1, ok: true}]);
  });

  it('shows the cached review while waiting for the replacement to load the engine', async () => {
    const bytes = Promise.withResolvers();
    const load = vi.fn(() => bytes.promise);
    const worker = engineWorker(createWasmCoach(load));
    const {coach, view} = await crashed(() => createCoachClient(worker));
    const pending = coach.review();
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    expect(view()).toMatchObject({unavailable: true, reviewing: false, review: [expect.objectContaining({number: 1})]});
    bytes.resolve(await loadBytes());
    await pending;
    expect(view().unavailable).toBe(false);
    await coach.review();
    expect(worker.replies).toHaveLength(1);
    await coach.why();
    expect(load).toHaveBeenCalledOnce();
  });

  it('never reports recovery if the replacement crashes before answering', async () => {
    const worker = {postMessage: vi.fn(), terminate: vi.fn()};
    const {coach, view, views} = await crashed(() => createCoachClient(worker));
    const start = views.length;
    const pending = coach.review();
    expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({op: 'ready'}));
    worker.onerror();
    await pending;
    expect(views.slice(start).every(state => state.unavailable)).toBe(true);
    expect(view()).toMatchObject({reviewing: false, review: [expect.objectContaining({number: 1})]});
  });

  it('keeps the review after a failed WASM load and retries on the next Review', async () => {
    const load = vi.fn(loadBytes).mockResolvedValueOnce(new Uint8Array());
    const worker = engineWorker(createWasmCoach(load));
    const {coach, view} = await crashed(() => createCoachClient(worker));
    await coach.review();
    expect(worker.replies[0].error.code).toBe('Unavailable');
    expect(view()).toMatchObject({unavailable: true, reviewing: false, review: [expect.objectContaining({number: 1})]});
    await coach.review();
    expect(load).toHaveBeenCalledTimes(2);
    expect(view().unavailable).toBe(false);
  });

  it('reports idle crashes immediately and keeps the finished review visible', async () => {
    const {coach, workers, view} = await crashed();
    expect(view()).toMatchObject({unavailable: true, guide: null, hint: null});
    await coach.review();
    const {review} = view();
    workers[1].onerror();
    expect(view()).toMatchObject({unavailable: true, reviewing: false});
    expect(view().review).toBe(review);
    expect(workers).toHaveLength(2);
  });

  it('ignores a late failure notification from a replaced client', async () => {
    let notify;
    const first = createCoachClient(engineWorker());
    const subscribe = first.onFailure;
    first.onFailure = listener => {notify = listener; subscribe(listener);};
    const next = createCoachClient(engineWorker());
    const {coach, view} = await crashed(vi.fn().mockReturnValueOnce(first).mockReturnValue(next));
    await coach.review();
    first.close();
    await coach.why();
    expect(view().unavailable).toBe(false);
    notify({code: 'Unavailable'});
    expect(view().unavailable).toBe(false);
  });

  it('closes cleanly with a readiness check pending and ignores subsequent errors', async () => {
    const worker = {postMessage: vi.fn(), terminate: vi.fn()};
    const client = createCoachClient(worker);
    const failed = vi.fn();
    client.onFailure(failed);
    const pending = expect(client.ready()).rejects.toMatchObject({code: 'Closed'});
    client.close();
    worker.onerror();
    await pending;
    await expect(client.ready()).rejects.toMatchObject({code: 'Closed'});
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(failed).not.toHaveBeenCalled();
  });

  it('is still gone after a review that needed no engine if no other one starts', async () => {
    const {coach, view} = await crashed(() => {throw new Error('no workers');});
    coach.spawn({...second, serial: 3});
    await vi.waitFor(() => expect(view().unavailable).toBe(true));
    await coach.review();
    expect(view()).toMatchObject({unavailable: true, reviewing: false, review: [expect.objectContaining({number: 1})]});
  });

  it('is replaced for a new game, but never after the coach was closed', async () => {
    const {coach, workers, view} = await crashed();
    coach.spawn({...opening, serial: 3, current: 'S'});
    expect(workers).toHaveLength(2);
    await workers[1].idle();
    expect(view()).toMatchObject({unavailable: false, locks: 0, guide: expect.stringMatching(/on ghost 1\.$/)});
    coach.close();
    coach.spawn({...opening, serial: 4, current: 'Z'});
    expect(workers).toHaveLength(2);
  });

  it('gives the last review back if it cannot make another, but not to another rank', async () => {
    let gone = false;
    const views = [];
    const coach = createPracticeCoach({rank: 'S', showGhosts() {}, onChange: view => views.push(view),
      client: {close() {}, search: async () => ({moves: []}), explainMove: async ({rank}) => {
        if (gone) throw Object.assign(new Error(), {code: 'Unavailable'});
        return {rank, headline: {text: 'Poor.'}, bullets: [], estimated_advantage: {grade: 'blunder', about_equal: false, score_delta: 900}};
      }}});
    coach.spawn({...opening, serial: 1});
    coach.spawn(second);
    await coach.review();
    const {review} = views.at(-1);
    expect(review).toHaveLength(1);
    gone = true;
    await coach.review();
    expect(views.at(-1)).toMatchObject({unavailable: true, reviewing: false});
    expect(views.at(-1).review).toBe(review);
    coach.setRank('DC');
    await vi.waitFor(() => expect(views.at(-1).reviewing).toBe(false));
    expect(views.at(-1).review).toBeNull();
    // It is still the review for the rank it was worded for.
    coach.setRank('S');
    await vi.waitFor(() => expect(views.at(-1)).toMatchObject({reviewing: false, review: [expect.anything()]}));
    expect(views.at(-1).review).toBe(review);
  });

  it('stays unavailable if no other one starts', async () => {
    const {coach, view} = await crashed(() => {throw new Error('no workers');});
    await coach.why();
    expect(view()).toMatchObject({unavailable: true, why: null, locks: 1});
  });
});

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
    expect(['DC', 'BA', 'S', 'SSU'].map(rank => DRILLS.filter(drill => drill.rank === rank && rulesOf(drill) === 'friends').length)).toEqual([2, 2, 2, 2]);
    expect(['DC', 'BA', 'S', 'SSU'].map(rank => DRILLS.filter(drill => drill.rank === rank && rulesOf(drill) === 'league').map(({topic}) => topic)))
      .toEqual([['half_turn'], ['garbage_timing'], ['surge', 'all_mini'], ['opener', 'garbage_timing']]);
  });

  it('are well formed', () => {
    expect(new Set(DRILLS.map(({id}) => id)).size).toBe(DRILLS.length);
    expect(new Set(DRILLS.map(({title}) => title)).size).toBe(DRILLS.length);
    for (const {id, rank, rules, title, goal, topic, board, queue, garbage_rows = 0, garbage = []} of DRILLS) {
      expect(isRank(rank) && [undefined, 'league'].includes(rules) && [title, goal, topic].every(Boolean), id).toBe(true);
      expect(queue, id).toMatch(/^[IOTSZJL]{7}$/);
      for (const row of board) expect(row, id).toMatch(/^(?!#{10})[.#]{10}$/);
      // A row of garbage has its one hole, and garbage on its way says where that will be.
      expect(garbage_rows, id).toBeLessThanOrEqual(board.length);
      if (garbage_rows) for (const row of board.slice(-garbage_rows)) expect(row.match(/\./g), id).toHaveLength(1);
      for (const {hole_hint} of garbage) expect(hole_hint, id).toBeOneOf([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    }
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
      const {moves: [{placement: {choice, path}}]} = await client.search({state: position, top: 1});
      const report = await client.explainMove({state: position, played: choice, spins: [choice.spin], rank: drill.rank});
      expect(report.estimated_advantage.about_equal).toBe(true);
      expect(report.proven_facts.find(({kind}) => kind === 'topped_out').played).toBe(0);
      const {lock, top_out} = await client.play({state: position, inputs: path});
      // What the player sees happen is what the coach judged.
      expect({...lock.played, outcome: lock.outcome, top_out}).toEqual({...choice, outcome: report.played_line[0].outcome, top_out: null});
      ({position} = lock);
      expect(position.garbage_rows).toBe(report.proven_facts.find(({kind}) => kind === 'garbage_rows').played);
      placed += 1;
    }
    expect(placed).toBeGreaterThanOrEqual(drill.queue.length - 1);
  }, 20000);

  it.each(DRILLS.map(drill => [drill.id, drill]))('%s has a best first move live and in review that the other accepts', async (_, drill) => {
    const state = startPosition(drill);
    for (const [preset, other] of [['live', 'deep'], ['deep', 'live']]) {
      const {moves: [{placement: {choice: played}}]} = await client.search({state, top: 1, preset});
      const {estimated_advantage} = await client.explainMove({state, played, spins: [played.spin], rank: drill.rank, preset: other});
      expect(estimated_advantage, `${other} judges the best ${preset} move`).toMatchObject({about_equal: true});
    }
  }, 20000);

  it('take several first moves from a beginner who keeps it flat, and none that buries a hole or that review regrets', async () => {
    const drill = DRILLS.find(({id}) => id === 'flat'), state = startPosition(drill);
    const {moves} = await client.search({state, top: 400});
    let good = 0;
    for (const {placement: {choice: played}} of moves) {
      const request = {state, played, spins: [played.spin], rank: drill.rank};
      const report = await client.explainMove(request);
      if (!report.estimated_advantage.about_equal) continue;
      good += 1;
      expect(report.proven_facts.find(({kind}) => kind === 'covered_holes')).toMatchObject({before: 0, played: 0});
      // Equal or good: about a quarter of a line at most, and never even an inaccuracy.
      const {estimated_advantage} = await client.explainMove({...request, preset: 'deep'});
      expect(estimated_advantage).toMatchObject({about_equal: true, grade: expect.stringMatching(/^(optimal|near_equal)$/)});
      expect(estimated_advantage.score_delta).toBeLessThan(50);
    }
    expect(good).toBeGreaterThanOrEqual(6);
  }, 20000);

  it.each([['live', true], ['live', false], ['deep', true], ['deep', false]])(
    'warn about a broken back-to-back chain with the %s search and hold %s', async (preset, hold_available) => {
      const drill = DRILLS.find(({id}) => id === 'b2b'), state = {...startPosition(drill), hold_available};
      const played = {piece: 'J', rotation: 'south', x: 8, y: 5, hold: false};
      const {headline, bullets, estimated_advantage: {grade}} = await client.explainMove({state, played, rank: drill.rank, preset});
      expect(['mistake', 'blunder']).toContain(grade);
      expect([headline, ...bullets].map(({topic}) => topic)).toEqual(expect.arrayContaining(['quad', 'back_to_back']));
    });

  const league = id => {
    const drill = DRILLS.find(each => each.id === id);
    return {rank: drill.rank, state: startPosition(drill)};
  };
  const best = async ({state}) => {
    const {moves: [{placement: {path}}]} = await client.search({state, top: 1});
    return {path, ...(await client.play({state, inputs: path}))};
  };

  it('show the League rule that each one is about', async () => {
    expect((await best(league('half-turn'))).path).toContain('rotate180');
    const timing = await best(league('timing'));
    expect(timing.lock.outcome).toMatchObject({lines: 1, garbage_risen: 0});
    expect(timing.lock.position.garbage).toEqual([{lines: 5, grace_ms: 0, hole_hint: 7}, {lines: 3, grace_ms: 300, hole_hint: 5}]);
    const {lock: surge} = await best(league('surge'));
    expect(surge.outcome).toMatchObject({surge: 4, attack: 4, sent: 2, packets: [0, 0, 2, 0, 0]});
    const {lock: mini} = await best(league('all-mini'));
    expect(mini).toMatchObject({played: {piece: 'S', spin: 'mini'}, outcome: {lines: 2, back_to_back: true}});
    const {lock: opener} = await best(league('opener'));
    expect(opener.outcome).toMatchObject({attack: 4, sent: 0, opener_cancelled: 4});
    expect(opener.position).toMatchObject({pieces_placed: 5, garbage: []});
    const pressure = league('pressure');
    expect(pressure.state.pieces_placed).toBe(14);
    expect(pressure.state.garbage.reduce((sum, {lines}) => sum + lines, 0)).toBeGreaterThanOrEqual(10);
    const {lock: held} = await best(pressure);
    expect(held.outcome).toMatchObject({lines: 1, garbage_risen: 0});
    expect(held.position.garbage).toEqual([
      {lines: 6, grace_ms: 0, hole_hint: 9},
      {lines: 4, grace_ms: 0, hole_hint: 4},
      {lines: 1, grace_ms: 300, hole_hint: 1},
    ]);
  });

  it('caps immediate League garbage at 8 rows and agrees live and deep on SS–U pressure', async () => {
    const {state, rank} = league('pressure');
    const pose = await client.play({state, inputs: []});
    expect(pose.rise_if_no_clear).toBe(8);
    expect(leagueStatus(state, pose, rank)).toEqual(['8 garbage rows can rise at this lock', '3 more on the way']);

    // Clearing defers the 11-row wave; locking without a clear lets 8 rise and leaves 3 queued.
    const noClear = await client.play({state, inputs: ['left', 'left', 'left', 'hard_drop']});
    expect(noClear.lock.outcome).toMatchObject({lines: 0, garbage_risen: 8});
    expect(noClear.lock.position.garbage).toEqual([
      {lines: 2, grace_ms: 0, hole_hint: 4},
      {lines: 1, grace_ms: 300, hole_hint: 1},
    ]);
    expect(noClear.rise_if_no_clear).toBe(3);

    for (const preset of ['live', 'deep']) {
      const report = await client.explainMove({state, played: noClear.lock.played, spins: [noClear.lock.played.spin], rank, preset});
      expect(['mistake', 'blunder']).toContain(report.estimated_advantage.grade);
      expect(report.headline.topic).toBe('garbage_timing');
      expect(report.best_line[0].outcome).toMatchObject({lines: 1, garbage_risen: 0});
      expect(report.verified_continuations).toEqual(expect.arrayContaining([
        expect.objectContaining({side: 'best', kind: 'quad', placement: 2}),
        expect.objectContaining({side: 'best', kind: 'garbage_dug'}),
      ]));
    }

    // A delayed front batch blocks later batches in queue order.
    const delayed = {...state, board: [], garbage_rows: 0,
      garbage: [{lines: 3, grace_ms: 900, hole_hint: 1}, {lines: 5, grace_ms: 0, hole_hint: 2}]};
    const delayedPose = await client.play({state: delayed, inputs: []});
    expect(delayedPose.rise_if_no_clear).toBe(0);
    expect(leagueStatus(delayed, delayedPose, 'DC')).toEqual(['8 more on the way']);

    // Legacy mocks without rise_if_no_clear still cap immediate rise at 8 in queue order.
    expect(leagueStatus(state, {b2b_level: 0, surge_charge: 0}, 'DC')).toEqual(['8 garbage rows can rise at this lock', '3 more on the way']);
    expect(leagueStatus(delayed, {b2b_level: 0, surge_charge: 0}, 'DC')).toEqual(['8 more on the way']);
  }, 20000);

  it('word a League lock for the rank', async () => {
    const {lock: {outcome}} = await best(league('surge'));
    expect(lockFacts(outcome, 'DC')).toEqual([]);
    expect(lockFacts(outcome, 'BA')).toEqual(['Attack 4', 'Sent 2', 'Cancelled 2']);
    expect(lockFacts(outcome, 'S')).toEqual(['Surge 4', 'Attack 4', 'Sent 2', 'Cancelled 2']);
    const quiet = {attack: 5, sent: 5, garbage_risen: 0, spin: 'none', lines: 2, surge: 4, packets: [1, 1, 2, 1, 0]};
    expect(lockFacts(quiet, 'BA')).toContain('Sent 5 as 1 + 1 + 2 + 1');
    expect(lockFacts((await best(league('opener'))).lock.outcome, 'SSU')).toEqual(['Attack 4', 'Sent 0', 'Cancelled 8', "4 of them by the opener's double"]);
    const {state} = league('surge'), pose = await client.play({state, inputs: []});
    expect(leagueStatus(state, pose, 'DC')).toEqual(['2 more on the way']);
    expect(leagueStatus(state, pose, 'S')).toEqual(['B2B x4', '4 lines stored for a Surge', '2 more on the way']);
    const timing = league('timing').state, timingPose = await client.play({state: timing, inputs: []});
    expect(leagueStatus(timing, timingPose, 'DC')).toEqual(['5 garbage rows can rise at this lock', '3 more on the way']);
  });

  it('say when a Friends chain is alive, once the rank knows about it', async () => {
    const b2b = startPosition(DRILLS.find(({id}) => id === 'b2b')), defend = startPosition(DRILLS.find(({id}) => id === 'defend'));
    expect(['DC', 'BA'].map(rank => friendsStatus(b2b, rank))).toEqual([[], ['Back-to-back is alive']]);
    expect(friendsStatus({...b2b, b2b: 0}, 'SSU')).toEqual([]);
    expect(friendsStatus(defend, 'DC')).toEqual(['6 garbage rows queued']);
    expect(friendsStatus({...defend, garbage: [{lines: 1}]}, 'DC')).toEqual(['1 garbage row queued']);
  });

  it.each(['live', 'deep'])('do not count a lost game in lines with the %s search', async preset => {
    const drill = DRILLS.find(({id}) => id === 'defend'), state = startPosition(drill);
    const {placement: {choice: played}} = (await client.search({state, top: 400})).moves.at(-1);
    const report = await client.explainMove({state, played, spins: [played.spin], rank: drill.rank, preset});
    expect(report.headline.text).toMatch(/^Your move tops out at once/);
    expect(costOf(report.estimated_advantage)).toBe('loses sooner');
    expect(costOf({score_delta: 260, terms: [['covered_holes', 200], ['top_out', -10]]})).toBe('2.6 lines behind');
  });

  it('list the League facts next to the others', async () => {
    const {state, rank} = league('surge');
    const {lock: {played}} = await client.play({state, inputs: ['left', 'left', 'left', 'hard_drop']});
    const report = await client.explainMove({state, played, spins: [played.spin], rank});
    expect(factRows(report)).toContainEqual({kind: 'surge_sent', label: 'Surge lines released', played: 0, best: 4, delta: -4});
    const low = await client.explainMove({state, played, spins: [played.spin], rank: 'BA'});
    expect(JSON.stringify([low.headline, low.bullets, factRows(low)])).not.toMatch(/surge/i);
  });
});
