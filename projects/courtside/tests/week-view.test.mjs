import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {estimateTimeline} from '../frontend/week-view.js'

const fixture = () => JSON.parse(readFileSync(new URL('./fixtures/simulation-dashboard.json', import.meta.url)))

test('estimate timeline uses every capture and marks each day close', () => {
  const timeline = estimateTimeline(fixture())
  assert.deepEqual(timeline.map(r => r.chance), [68.6, 80.9, 82.2])
  assert.deepEqual(timeline.map(r => r.dayClose), [true, false, true])
  const old = fixture(); delete old.captures
  assert.deepEqual(estimateTimeline(old).map(r => r.band), [null, null])
  const early = fixture(); early.captures = early.captures.slice(2)
  assert.deepEqual(estimateTimeline(early).map(r => r.chance), [68.6, 82.2], 'history fills the time before captures began')
})
