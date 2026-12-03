import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {contractErrors} from '../frontend/simulation-contract.js'

const fixture = () => JSON.parse(readFileSync(new URL('./fixtures/simulation-dashboard.json', import.meta.url)))

test('reference fixture satisfies the dashboard contract', () => {
  assert.deepEqual(contractErrors(fixture()), [])
})

test('old snapshots pass in lenient mode but fail strict checks', () => {
  const old = fixture()
  delete old.captures
  old.performance.forEach(day => { delete day.lineup; delete day.lab_coverage; delete day.baseline_captured_at })
  assert.deepEqual(contractErrors(old, {requireAdditions:false}), [])
  assert.ok(contractErrors(old).length > 0)
})

test('rejects invented zeros, bad reasons and unordered captures', () => {
  const data = fixture()
  const day = data.performance.find(d => d.lineup[0].left_out.length)
  day.lineup[0].left_out[0].reason = 'rested'
  day.lineup[0].started += 1
  data.captures.reverse()
  const errors = contractErrors(data).join('\n')
  assert.match(errors, /bad reason/)
  assert.match(errors, /started must equal games/)
  assert.match(errors, /strictly ordered/)
})
