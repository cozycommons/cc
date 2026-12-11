import test from 'node:test'
import assert from 'node:assert/strict'
import {valueReadRows,valueReadRow,readChip,marks,scale,why} from '../frontend/value-read-view.js'

const feed={par:1.46,rows:[
 {id:1,name:'Kevin Durant',owner:'ours',team_id:3,market:43,ours:34.6,over:7,luck_part:-1.3,neutral_ours:33.3,season:35.7,last:36,last_luck:3,window_games:5,minutes_last:32.4,minutes_before:33.9,read:'real',direction:'high',label:'Market high: real gap'},
 {id:2,name:'Kenrich Williams',owner:'free agent',team_id:0,market:15.5,ours:26.7,over:-12.7,luck_part:null,neutral_ours:null,read:'minutes',direction:'low',label:'Market low: minutes up, check why'},
 {id:3,name:'Evan Mobley',owner:'Team 1',team_id:7,market:40,ours:38,over:0.6,luck_part:null,read:'fair',direction:null,label:'Fair price'}]}

test('groups split ours, the wire and rivals, and the search narrows by name',()=>{
 assert.deepEqual(valueReadRows(feed,'ours').map(r=>r.id),[1])
 assert.deepEqual(valueReadRows(feed,'free').map(r=>r.id),[2])
 assert.deepEqual(valueReadRows(feed,'rivals','mob').map(r=>r.id),[3])
 assert.deepEqual(valueReadRows(feed,'rivals','zzz'),[])
 assert.equal(valueReadRow(feed,9),null)
})

test('a real high gap reads in the home tone, a minutes shift is a caution, and marks skip unknowns',()=>{
 assert.deepEqual(readChip(feed.rows[0]),{label:'Market high: real gap',tone:'home'})
 assert.equal(readChip(feed.rows[1]).tone,'danger')
 assert.deepEqual(marks(feed.rows[1]).map(m=>m.kind),['market','ours'])
 const axis=scale(feed.rows);assert.ok(axis.x(axis.lo)>=2&&axis.x(axis.hi)<=98)
})

test('the sheet lines lead with the numbers and say when there is no luck read',()=>{
 const [gap,luck,mins]=why(feed.rows[0],feed.par)
 assert.equal(gap,'Market 43.0 · ours 34.6 · +7.0/g past par (+1.5)')
 assert.equal(luck,'Ours without shooting luck 33.3 (-1.3) · last 5 36.0, +3.0 of it luck · season 35.7')
 assert.equal(mins,'Minutes 32.4 last 5 vs 33.9 before')
 assert.equal(why(feed.rows[1])[1],'No luck read: fewer than 3 games in 15 days')
})
