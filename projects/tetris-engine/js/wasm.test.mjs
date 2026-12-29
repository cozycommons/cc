// Plays tactical positions through the `.wasm` that the Arcade ships: `node --test js/wasm.test.mjs`.
// With `ENGINE_WASM=build` it builds the current source with cargo and tests that instead.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadEngine } from '../../commons/web/src/arcade/coach/tetris-engine.mjs'

const SHIPPED = fileURLToPath(new URL('../../commons/web/src/arcade/coach/tetris-engine.wasm', import.meta.url))

function build() {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const target = 'wasm32-unknown-unknown'
  execFileSync('cargo', ['build', '--locked', '--release', '--target', target, '-j', '2'], {
    cwd: root,
    env: { ...process.env, CARGO_TARGET_DIR: `${root}target` },
    stdio: 'inherit',
  })
  return `${root}target/${target}/release/tetris_engine.wasm`
}

const { ENGINE_WASM: source = 'shipped' } = process.env
assert.ok(['shipped', 'build'].includes(source), 'ENGINE_WASM must be shipped or build')
const engine = await loadEngine(await readFile(source === 'build' ? build() : SHIPPED))

const well = (rows, row = '#########.') => Array(rows).fill(row)
const position = (board, active, queue, more) => ({
  ruleset: 'tetris_friends', board, active, queue: [...queue], hold_available: false, ...more,
})

const POSITIONS = {
  'covers the garbage hole': {
    state: position(['##......##', ...well(5, '####.#####')], 'O', 'SZOIL', { garbage_rows: 5 }),
    move: { x: 4, y: 6 }, rank: 'BA', topic: 'garbage_access', says: /garbage hole is 2 line clears away/, fact: ['garbage_access', 1],
  },
  'breaks back-to-back': {
    state: position(['#######...', ...well(4)], 'J', 'OSZLT', { b2b: 1 }),
    move: { x: 8, y: 5, rotation: 'south' }, rank: 'BA', topic: 'back_to_back', says: /breaks your back-to-back/, fact: ['back_to_back', -1],
  },
  'breaks back-to-back and gives up the next Quad': {
    state: position(['#######...', ...well(4)], 'J', 'IOSZT', { b2b: 1 }),
    move: { x: 8, y: 5, rotation: 'south' }, rank: 'BA', topic: 'quad', says: /leads to a Quad 1 piece later/, fact: ['back_to_back', -1],
    next: 'back_to_back',
  },
  'misses a T-Spin Double': {
    state: position(['####......', '###...####', '####.#####'], 'T', 'SZOZS'),
    move: { x: 7, y: 2 }, rank: 'BA', topic: 't_spin', says: /is a T-Spin Double right now/, fact: ['lines_sent', -4],
  },
  'ignores lethal garbage': {
    state: position(well(14), 'I', 'SZOLJ', { garbage: [{ lines: 8, grace_ms: 0 }] }),
    move: { x: 4, y: 14 }, rank: 'SSU', topic: 'survival', says: /tops out at once.*letting 8 garbage rows rise/, fact: ['topped_out', 1],
  },
  'is about as good': {
    state: position([], 'O', 'SZOZS'),
    move: { x: 0, y: 0 }, rank: 'SSU', topic: 'verdict', says: /^About equal/, fact: ['covered_holes', 0],
  },
}
const played = (state, { x, y, rotation = 'north' }) => ({ piece: state.active, x, y, rotation })

for (const [name, { state, move, rank, topic, says, fact, next }] of Object.entries(POSITIONS)) {
  test(`explains a move that ${name}`, (t) => {
    const request = { state, played: played(state, move) }
    const report = engine.explainMove({ ...request, rank })
    t.diagnostic(`${report.headline.text} [${report.live_hint}]`)
    assert.equal(report.headline.topic, topic)
    assert.match(report.headline.text, says)
    if (next) assert.equal(report.bullets[0].topic, next)
    const proven = report.proven_facts.find(({ kind }) => kind === fact[0])
    assert.equal(Math.sign(proven.delta), Math.sign(fact[1]))
    if (topic === 'verdict') assert.deepEqual([report.bullets, report.live_hint], [[], null])
    else assert.ok(['mistake', 'blunder'].includes(report.estimated_advantage.grade))

    const choice = engine.analyzeChoice(request)
    assert.equal(choice.best.eval.score - choice.played.eval.score, report.estimated_advantage.score_delta)
    assert.deepEqual(engine.search({ state, top: 1 }).moves[0].placement.path, report.best_line[0].path)
  })
}

test('plays League Season 2 inputs that the explanation then judges', () => {
  const state = {
    ruleset: 'tetrio_league', ruleset_version: 2, board: ['##.....###', '###.######', '##..######'],
    active: 'J', queue: [...'OISZTL'], pieces_placed: 14,
  }
  const config = { depth: 3, width: 60, extension: 1 }
  const [{ placement }] = engine.search({ state, top: 1, config }).moves
  assert.ok(placement.path.includes('rotate180'))
  const { lock, top_out } = engine.play({ state, inputs: placement.path })
  assert.deepEqual([lock.played, top_out], [placement.choice, null])
  assert.equal(lock.position.active, 'O')
  const [step] = engine.explainMove({ state, played: lock.played, rank: 'S', config }).played_line
  assert.deepEqual(step.outcome, lock.outcome)
  assert.equal(engine.play({ state, inputs: ['left', 'rotate180'] }).lock, null)
  assert.throws(() => engine.play({ state, inputs: ['hard_drop', 'left'] }), /inputs after/)
  assert.throws(() => engine.play({ state: { ...state, ruleset_version: 1 }, inputs: [] }), /unsupported/)
})

test('previews rise_if_no_clear with the 8-row cap, queue order and elapsed time', () => {
  const garbage = [
    { lines: 6, grace_ms: 0, hole_hint: 9 },
    { lines: 4, grace_ms: 334, hole_hint: 4 },
    { lines: 1, grace_ms: 900, hole_hint: 1 },
  ]
  const state = {
    ruleset: 'tetrio_league', ruleset_version: 2, pieces_placed: 14,
    board: ['###....###', '####...###', ...well(4, '###.######')],
    garbage_rows: 4, active: 'L', queue: [...'OISZTJ'], garbage,
  }
  assert.equal(engine.play({ state, inputs: [] }).rise_if_no_clear, 8)
  assert.equal(engine.play({ state, inputs: [], config: { ms_per_piece: 200 } }).rise_if_no_clear, 6)

  const delayedFront = {
    ...state, board: [], garbage_rows: 0,
    garbage: [{ lines: 3, grace_ms: 900, hole_hint: 1 }, { lines: 5, grace_ms: 0, hole_hint: 2 }],
  }
  assert.equal(engine.play({ state: delayedFront, inputs: [] }).rise_if_no_clear, 0)

  const cleared = engine.play({ state, inputs: ['right', 'hard_drop'] })
  assert.equal(cleared.lock.outcome.lines, 1)
  assert.equal(cleared.lock.outcome.garbage_risen, 0)
  assert.equal(cleared.rise_if_no_clear, 8)
  assert.deepEqual(cleared.lock.position.garbage, [
    { lines: 6, grace_ms: 0, hole_hint: 9 },
    { lines: 4, grace_ms: 0, hole_hint: 4 },
    { lines: 1, grace_ms: 300, hole_hint: 1 },
  ])

  const noClear = engine.play({ state, inputs: ['left', 'left', 'left', 'hard_drop'] })
  assert.equal(noClear.lock.outcome.lines, 0)
  assert.equal(noClear.lock.outcome.garbage_risen, 8)
  assert.equal(noClear.rise_if_no_clear, 3)
  assert.deepEqual(noClear.lock.position.garbage, [
    { lines: 2, grace_ms: 0, hole_hint: 4 },
    { lines: 1, grace_ms: 300, hole_hint: 1 },
  ])
  assert.equal(engine.play({ state: noClear.lock.position, inputs: [] }).rise_if_no_clear, 3)
})

test('replays the position after a clear with combo and b2b at their cap', () => {
  const quad = ['rotate_cw', ...Array(5).fill('right'), 'hard_drop']
  for (const chain of [{ combo: 1000 }, { b2b: 1000 }, { combo: 1000, b2b: 1000 }]) {
    const state = {
      ruleset: 'tetrio_league', ruleset_version: 2, board: ['#.........', ...well(8)],
      active: 'I', queue: [...'IOSZ'], pieces_placed: 14, ...chain,
    }
    const first = engine.play({ state, inputs: quad })
    const { position } = first.lock
    for (const [name, count] of Object.entries(chain)) assert.equal(position[name], count)
    assert.equal(engine.play({ state: position, inputs: [] }).surge_charge, first.surge_charge)
    assert.equal(engine.play({ state: position, inputs: quad }).lock.position.active, 'O')
  }
})

test('refuses bad requests and keeps working', () => {
  const { state } = POSITIONS['misses a T-Spin Double']
  assert.throws(() => engine.search({}), /missing field/)
  const buried = { state, played: played(state, { x: 1, y: 0 }), rank: 'S' }
  assert.throws(() => engine.explainMove(buried), /IllegalMove/)
  assert.equal(engine.search({ state, top: 3 }).moves.length, 3)
})

test('refuses search settings that cannot work, in every call', () => {
  const { state, move } = POSITIONS['misses a T-Spin Double']
  const calls = {
    search: { state },
    analyzeChoice: { state, played: played(state, move) },
    explainMove: { state, played: played(state, move), rank: 'S' },
    play: { state, inputs: [] },
  }
  const refused = [
    [{ depth: 0 }, /depth must be 1 to 32/],
    [{ depth: 33 }, /depth must be 1 to 32/],
    [{ width: 0 }, /width must be at least 1/],
    [{ extension: 33 }, /extension is above 32/],
    [{ hole_samples: 11 }, /hole_samples is above 10/],
  ]
  for (const [name, request] of Object.entries(calls)) {
    for (const [config, message] of refused) {
      assert.throws(() => engine[name]({ ...request, config }), message, `${name} ${JSON.stringify(config)}`)
    }
    assert.ok(engine[name]({ ...request, config: { depth: 1, width: 1, extension: 0, hole_samples: 1 } }))
  }
})

test('measures warm latency', (t) => {
  const cases = Object.values(POSITIONS).map((each) => {
    return { ...each, state: { ...each.state, hold: 'L', hold_available: true } }
  })
  const time = (label, run) => {
    cases.forEach(run)
    const times = Array.from({ length: 60 }, (_, index) => {
      const start = performance.now()
      run(cases[index % cases.length])
      return performance.now() - start
    }).sort((a, b) => a - b)
    t.diagnostic(`${label}: p50 ${times[29].toFixed(1)} ms, p95 ${times[56].toFixed(1)} ms`)
  }
  const live = { depth: 3, width: 60, extension: 1 }
  for (const [label, config] of [['default', {}], ['live', live]]) {
    time(`search_json, ${label}`, ({ state }) => engine.search({ state, config }))
    time(`explain_move_json, ${label}`, ({ state, move, rank }) =>
      engine.explainMove({ state, played: played(state, move), rank, config }))
  }
})
