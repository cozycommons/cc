import test from 'node:test'
import assert from 'node:assert/strict'
import {moveGroups,restRiskRows,restRiskTotal} from '../frontend/plan-page.js'

test('rest risk shares This week moves, one row per day, without a second adjusted total',()=>{
 const data={this_week:{from:'2026-11-10',through:'2026-11-15',gain:12,steps:[]},rest_risk:{plain_total:420,adjusted_total:416.5,rows:[
  {date:'2026-11-14',name:'Zion',p_sit:.1},{date:'2026-11-14',name:'Bam',p_sit:.05}]}}
 assert.equal(restRiskRows(data).length,1)
 const group=moveGroups(data)[0]
 assert.equal(group.rows[0].text,'Rest risk: Zion 10%, Bam 5%')
 assert.doesNotMatch(group.detail,/rest-adjusted|plan total/)
 assert.equal(restRiskTotal({}),'')
})
