import test from 'node:test'
import assert from 'node:assert/strict'
import {playerIds} from '../frontend/player-photos.js'
test('player photos keep verified ESPN identifiers',()=>{
  assert.ok(Object.values(playerIds).every(id=>Number.isInteger(id)&&id>0))
  assert.equal(playerIds['LeBron James'],1966)
})
