import test from 'node:test'
import assert from 'node:assert/strict'
import {ptHint} from '../frontend/ui/state.js'
import {runTime,ptDay} from '../frontend/autopilot-view.js'
const lock=Date.parse('2026-11-06T00:00:00Z') // 4:00 PM PT Thursday
const inZone=(zone,run)=>{const was=process.env.TZ;process.env.TZ=zone;try{return run()}finally{process.env.TZ=was}}
test('deadlines add a PT hint only off Pacific, with the weekday when the day differs',()=>{
 assert.equal(inZone('America/Los_Angeles',()=>ptHint(lock)),'')
 assert.equal(inZone('America/New_York',()=>ptHint(lock)),' (4:00 PM PT)')
 assert.equal(inZone('Asia/Tokyo',()=>ptHint(lock)),' (Thu 4:00 PM PT)')
 assert.equal(ptHint(NaN),'')
})
test('autopilot run times read locally while its days stay Pacific',()=>{
 assert.match(inZone('America/New_York',()=>runTime(lock)),/^7:00 PM \(4:00 PM PT\)$/i)
 assert.equal(inZone('Asia/Tokyo',()=>ptDay(lock)),'2026-11-05')
})
