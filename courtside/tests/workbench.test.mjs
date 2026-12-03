import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {togglePiece as toggle,packageQuery} from '../frontend/trade-workbench.js'
const source=readFileSync(new URL('../frontend/TradeWorkbench.jsx',import.meta.url),'utf8')
test('package picker caps at three, permits removing a selected piece',()=>{
  assert.deepEqual(toggle([1,2,3],4),[1,2,3])
  assert.deepEqual(toggle([1,2,3],2),[1,3])
  assert.deepEqual(toggle([1],2),[1,2])
})
test('workbench explains market proxy and unconfirmed odds',()=>{
  assert.match(source,/Playoff odds not run/)
  assert.doesNotMatch(source,/<summary>(Odds|Weighting)<\/summary>/)
})

test('query serializes both packages',()=>assert.equal(packageQuery(2,[1,3],[4]),'partner=2&give=1%2C3&get=4'))
