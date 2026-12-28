// @vitest-environment node
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import {engineWorker, loadBytes} from './coach.fixture.js';
import {Board} from './board.js';
import {boardOf, moveCells, toMove} from './coach-rules.js';
import {placements} from './search.js';
import {PIECES, cellsKey} from './srs.js';
import {createCoachClient, createWasmCoach, PRESETS} from './wasm-coach.js';

const T_DOUBLE = ['####......', '###...####', '####.#####'];
const position = (board, active, queue = 'SZOZS', more) => ({
  ruleset: 'tetris_friends', board, active, queue: [...queue], hold_available: false, ...more,
});
const spin = {piece: 'T', rotation: 'south', x: 4, y: 1};

describe('the shipped .wasm', () => {
  const load = vi.fn(loadBytes);
  const coach = createWasmCoach(load);

  it('finds the T-Spin Double and explains missing it', async () => {
    const state = position(T_DOUBLE, 'T');
    const {moves: [best]} = await coach.search({state, top: 1});
    expect(best.placement.choice).toMatchObject({...spin, spin: 'full'});
    const played = {piece: 'T', rotation: 'north', x: 7, y: 2};
    const report = await coach.explainMove({state, played, rank: 'BA', preset: 'deep'});
    expect(report.headline.text).toMatch(/is a T-Spin Double right now/);
    expect(report.live_hint).toBe('Look for the T-Spin.');
    expect((await coach.search({state, top: 3})).moves).toHaveLength(3);
    expect(load).toHaveBeenCalledOnce();
  });

  it('takes the first spin the piece could have made', async () => {
    const report = await coach.explainMove({state: position(T_DOUBLE, 'T'), played: spin, spins: ['full', 'mini', 'none'], rank: 'S'});
    expect(report.estimated_advantage.grade).toBe('optimal');
    // Too far from any wall to spin, so only the plain landing is legal.
    const flat = await coach.explainMove({state: position([], 'T'), played: {piece: 'T', rotation: 'north', x: 4, y: 0},
      spins: ['full', 'mini', 'none'], rank: 'S'});
    expect(flat.played_line[0].outcome.spin).toBe('none');
  });

  it.each([
    ['an empty request', {}, 'InvalidRequest', /missing field/],
    ['a crooked row', {state: position(['###'], 'T')}, 'InvalidRequest', /ten of/],
    ['a search with its own limits', {state: position([], 'T'), config: {depth: 99}, preset: 'huge'}, 'InvalidRequest', /preset/],
    ['a buried move', {state: position(T_DOUBLE, 'T'), played: {piece: 'T', rotation: 'north', x: 1, y: 0}, rank: 'S'}, 'IllegalMove', /IllegalMove/],
  ])('refuses %s and keeps working', async (_, request, code, message) => {
    await expect(coach.explainMove({played: spin, rank: 'S', ...request})).rejects.toMatchObject({code, message: expect.stringMatching(message)});
    expect((await coach.search({state: position([], 'I'), top: 1})).moves).toHaveLength(1);
  });

  it('retries a load that failed', async () => {
    const flaky = vi.fn(loadBytes).mockRejectedValueOnce(new Error('offline'));
    const second = createWasmCoach(flaky);
    await expect(second.search({state: position([], 'I')})).rejects.toMatchObject({code: 'Unavailable'});
    expect((await second.search({state: position([], 'I'), top: 1})).moves).toHaveLength(1);
  });

  it('plays ordered inputs under both rulesets', async () => {
    const friends = position(T_DOUBLE, 'T');
    const {moves: [{placement}]} = await coach.search({state: friends, top: 1});
    const {lock} = await coach.play({state: friends, inputs: placement.path});
    expect(lock).toMatchObject({played: {...spin, spin: 'full'}, outcome: {lines: 2, attack: 4}, position: {active: 'S', b2b: 1}});
    const report = await coach.explainMove({state: friends, played: lock.played, spins: [lock.played.spin], rank: 'S'});
    expect(report.estimated_advantage.grade).toBe('optimal');
    await expect(coach.play({state: friends, inputs: ['rotate180']})).rejects.toMatchObject({code: 'InvalidRequest', message: expect.stringMatching(/tetrio_league/)});
    const league = {...friends, ruleset: 'tetrio_league', ruleset_version: 2};
    expect((await coach.play({state: league, inputs: ['rotate180', 'left']})).active).toMatchObject({rotation: 'south', x: 3});
    for (const wrong of [{ruleset_version: 1}, {speed_milli: 1000}]) {
      await expect(coach.play({state: {...league, ...wrong}, inputs: []})).rejects.toMatchObject({code: 'InvalidRequest'});
    }
    await expect(coach.play({state: {...friends, pieces_placed: 2}, inputs: []})).rejects.toMatchObject({code: 'InvalidRequest'});
    await expect(coach.play({state: league, inputs: [], preset: 'huge'})).rejects.toMatchObject({code: 'InvalidRequest'});
  });

  it('loads a new engine after a crash and plays on', async () => {
    const reload = vi.fn(loadBytes);
    const crashing = createWasmCoach(reload);
    const request = {state: position([], 'T'), inputs: ['left']};
    await crashing.play(request);
    const parse = vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {throw new WebAssembly.RuntimeError('unreachable');});
    await expect(crashing.play(request)).rejects.toMatchObject({code: 'EngineFailure'});
    parse.mockRestore();
    expect((await crashing.play(request)).active.x).toBe(3);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('gives back the memory of every call', async () => {
    const grow = vi.spyOn(WebAssembly.Memory.prototype, 'buffer', 'get');
    const state = position(T_DOUBLE, 'T');
    const size = async () => {
      await coach.search({state, top: 400});
      return grow.mock.results.at(-1).value.byteLength;
    };
    await size();
    const warm = await size();
    for (let i = 0; i < 60; i++) await size();
    expect(await size()).toBe(warm);
    grow.mockRestore();
  });

  it('agrees with the page about which cells a move fills', async () => {
    for (const board of [T_DOUBLE, ['##........', '####..####'], ['.#########', '.#########', '....###...']]) {
      const well = Board.fromRows([...board].reverse());
      for (const piece of PIECES) {
        const {moves} = await coach.search({state: position(board, piece, ''), top: 400});
        const keys = new Set(moves.map(({placement: {choice}}) => cellsKey(moveCells(choice))));
        for (const {state, key} of placements(well, piece)) {
          expect(cellsKey(moveCells(toMove(piece, state)))).toBe(key);
          expect(keys, `${piece} at ${key}`).toContain(key);
        }
      }
      expect(boardOf(position(board, 'T')).key()).toBe(well.key());
    }
  });
});

describe('requests to the worker', () => {
  const ask = (client, x, lane) => client.search({state: position([], 'I', 'O'.repeat(x)), top: x}, lane).then(({moves}) => moves.length, error => error.code);

  it('runs only the newest waiting request of a lane', async () => {
    const client = createCoachClient(engineWorker());
    const answers = await Promise.all([ask(client, 1, 'ghost'), ask(client, 2, 'ghost'), ask(client, 3, 'ghost'), ask(client, 4, 'review')]);
    expect(answers).toEqual(['Superseded', 'Superseded', 3, 4]);
  });

  it('keeps the order of the inputs and answers them before anything else', async () => {
    const client = createCoachClient(engineWorker());
    const order = [];
    const review = client.search({state: position([], 'I'), top: 1}, 'review').then(() => order.push('review'));
    const inputs = ['left', 'left', 'rotate_cw', 'right'];
    const steps = inputs.map((_, i) => client.play({state: position([], 'T'), inputs: inputs.slice(0, i + 1)}).then(({active}) => {
      order.push('play');
      return active;
    }, ({code}) => code));
    // Each request has all the inputs before it, so replacing the waiting ones loses nothing.
    expect(await Promise.all(steps)).toEqual(['Superseded', 'Superseded', 'Superseded', expect.objectContaining({rotation: 'east', x: 3})]);
    await review;
    expect(order).toEqual(['play', 'review']);
  });

  it('lets a live question in between two reviews', async () => {
    const order = [];
    const worker = engineWorker({search: async ({name}) => {order.push(name); await new Promise(done => setTimeout(done, 5));}});
    const client = createCoachClient(worker);
    const first = client.search({name: 'review 1'}, 'review');
    await vi.waitFor(() => expect(order).toEqual(['review 1']));
    await Promise.all([first, client.search({name: 'review 2'}, 'review'), client.search({name: 'live'}, 'live')]);
    expect(order).toEqual(['review 1', 'live', 'review 2']);
  });

  it('answers malformed messages and settles everything when the worker dies', async () => {
    const worker = engineWorker();
    for (const message of [null, {id: 1, op: 'constructor', lane: 'live', request: {}}, {id: 2, op: 'search', lane: 'x', request: {}}]) worker.postMessage(message);
    expect(worker.replies.map(({error}) => error.code)).toEqual(Array(3).fill('InvalidRequest'));
    const client = createCoachClient({postMessage() {}, terminate() {}});
    const dead = {postMessage() {}, terminate: vi.fn()}, lost = createCoachClient(dead);
    const waiting = expect(lost.search({})).rejects.toMatchObject({code: 'Unavailable'});
    dead.onerror();
    await waiting;
    await expect(lost.search({})).rejects.toMatchObject({code: 'Unavailable'});
    const closing = expect(client.search({})).rejects.toMatchObject({code: 'Closed'});
    client.close();
    await closing;
  });
});

describe('practice-worker.js', () => {
  const worker = {postMessage: vi.fn()};
  beforeAll(async () => {
    vi.stubGlobal('self', worker);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(await loadBytes())));
    await import('./practice-worker.js');
  });
  afterAll(() => vi.unstubAllGlobals());
  const event = {origin: '', source: null, isTrusted: true};

  it('loads the .wasm by its asset address and answers with it', async () => {
    const request = {state: position(T_DOUBLE, 'T'), top: 1, preset: 'live'};
    worker.onmessage({...event, origin: 'https://evil.test', data: {id: 1, op: 'search', lane: 'live', request}});
    worker.onmessage({...event, data: {id: 2, op: 'search', lane: 'live', request}});
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalled());
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({id: 2, ok: expect.objectContaining({depth: PRESETS.live.depth})});
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/tetris-engine\.wasm/));
  });
});
