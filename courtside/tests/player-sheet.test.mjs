import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {blowouts,roleLine,sheetView,spark} from '../frontend/player-sheet.js'
const games=n=>Array.from({length:n},(_,i)=>({date:`2026-10-${String(20+i).padStart(2,'0')}`,minutes:30+i,fpts:20+i}))
const feeds={
 radar:{date:'2026-11-04',roster_review:[{id:7,name:'Ann Able',pos:'PG',injury:'OUT',injury_report:{type:'Ankle',return_date:'2026-11-08'},season_dates:['2026-11-02','2026-11-04','2026-11-06','2026-11-07','2026-11-09','2026-11-11'],health_context:{status:'OUT'}}]},
 simulation:{injury_returns:{7:{first_back:'2026-11-07'}}},
 eye:{recent_fpts:{7:[...games(9),{date:'2026-10-30',minutes:0,fpts:null,dnp:true}]},players:{7:{minutes_trend:{minutes:31,espn_minutes:26,points:24,baseline:20},takes:[{creator:'Small Guy',published_at:'2026-11-02T00:00:00Z',stance:'hold',label:'ahead',reason:'role grows',url:'https://www.youtube.com/watch?v=source'}]}}}}
test('the sheet joins radar, the forecast return and the eye-test feed by player id',()=>{
 const v=sheetView({id:7,name:'Ann Able'},feeds)
 assert.equal(v.health.label,'Out');assert.equal(v.health.type,'Ankle');assert.equal(v.health.back,'2026-11-07')  // The forecast's first game back wins.
 assert.deepEqual(v.next.map(g=>g.date),['2026-11-06','2026-11-07','2026-11-09','2026-11-11'])  // Only dates after today.
 assert.equal(v.fpts.games,9);assert.equal(v.fpts.dnps,1);assert.equal(v.fpts.latest,28);assert.equal(v.fpts.mean,24)
 assert.match(v.trend,/^Minutes trend 31\.0 min/)  // Eye test, kept apart from the box-score minutes line.
 assert.equal(v.takes.length,1);assert.match(v.takes[0].line,/^Small Guy .*hold \(ahead\)/)
 const healthy=sheetView({id:7,name:'Ann Able'},{radar:{date:'2026-11-04',roster_review:[{id:7,role_context:{games:[{date:'2026-11-04'},{date:'2026-11-06'}]}}]}})
 assert.deepEqual(healthy.next.map(g=>g.date),['2026-11-06'])  // Healthy players have no season_dates; the depth chart's games stand in.
 const out=sheetView({id:8,name:'Nobody'},feeds)
 assert.equal(out.fpts,null);assert.deepEqual(out.next,[]);assert.deepEqual(out.eye,[])
})
test('role-v1 reads as role, minutes before and now, trend and cause, labeled unproven',()=>{
 assert.equal(roleLine({role:'starter, rotation',prior_minutes:20.4,minutes:27.6,trend:'growing',cause:'teammate out',covering:['Scottie Barnes','Kawhi Leonard','X']}),
  'starter, rotation · 20→28 min · growing (teammate out: Scottie Barnes, Kawhi Leonard) · unproven')
 assert.equal(roleLine({role:'bench, fringe',prior_minutes:14,minutes:13,trend:'steady',cause:null}),'bench, fringe · 14→13 min · steady · unproven')
 assert.equal(roleLine(null),null)
 // role-v1.1: under 10 played games the trajectory label and minutes stand in for the trend.
 assert.equal(roleLine({role:'bench, rotation',trend:null,trajectory:{label:'steady',established:21.5,now:21.4}}),'bench, rotation · 22→21 min · steady · unproven')
 assert.equal(sheetView({id:7},{...feeds,eye:{...feeds.eye,players:{7:{role:{role:'starter, core',prior_minutes:30,minutes:31,trend:'steady'}}}}}).role,'starter, core · 30→31 min · steady · unproven')
})
test('blowout minutes list the newest flagged games, labeled',()=>{
 const rows=[{date:'2026-10-27',minutes:2,garbage:{minutes:1.94,flag:'garbage'}},{date:'2026-10-29',minutes:2},{date:'2026-11-02',minutes:20,garbage:{minutes:1.03,flag:'ambiguous'}}]
 assert.deepEqual(blowouts(rows),['Nov 2 1.0 of 20 min, unclear','Oct 27 1.9 of 2 min, mostly garbage'])
 assert.match(blowouts([{date:'2026-11-02',minutes:20,garbage:{minutes:1,flag:'ambiguous',judge:{answer:'no',confidence:.7}}}])[0],/unclear, judge no 70%$/)
 assert.deepEqual(sheetView({id:7},feeds).blowouts,[])
})
test('a day-to-day player has no return date and one game is no line',()=>{
 const v=sheetView({id:7,name:'Ann Able',health:'DAY_TO_DAY'},feeds)
 assert.equal(v.health.back,null);assert.equal(v.health.hurt,true)
 assert.equal(spark([{fpts:3}],'fpts'),null)
})
test('the sheet body renders its sections without a DOM, eye test labeled',()=>{
 const require=createRequire(new URL('../frontend/package.json',import.meta.url)),{buildSync}=require('esbuild')
 const result=buildSync({stdin:{contents:`import React from 'react';import {renderToStaticMarkup as render} from 'react-dom/server';import {SheetBody} from './PlayerSheet.jsx';export default (v,verdict)=>render(React.createElement(SheetBody,{view:v,titleId:'t',verdict,onLink:()=>{}}))`,resolveDir:new URL('../frontend/',import.meta.url).pathname,loader:'jsx'},bundle:true,platform:'node',format:'cjs',write:false,loader:{'.css':'empty'}})
 const dir=fs.mkdtempSync(path.join(tmpdir(),'courtside-sheet-')),file=path.join(dir,'bundle.cjs')
 fs.writeFileSync(file,result.outputFiles[0].text)
 try{
  const html=require(file).default(sheetView({id:7,name:'Ann Able'},feeds))
  for(const text of ['Ann Able','Ankle','provisional','FPTS','Minutes','Next games','Eye test, not in decisions','Role, tier and projections'])assert.ok(html.includes(text),text)
  assert.match(html,/href="https:\/\/www\.youtube\.com\/watch\?v=source"[^>]*>Source video<\/a>/)
 const bare=require(file).default(sheetView({id:9,name:'Bo Bare'},{}))
  const judged=require(file).default(sheetView({id:7,name:'Ann Able'},feeds),{verdict:'Drop candidate',tone:'danger',why:['17/game, under the 20 hold bar'],caveat:"Model's view, not an order · check trades first",link:{label:'Moves · Hold list',target:'cs-mv-hold'},unknown:['trades']})
  for(const text of ['Drop candidate','under the 20 hold bar','check trades first','Moves · Hold list','Unknown: trades'])assert.ok(judged.includes(text),text)
  assert.ok(judged.indexOf('Drop candidate')<judged.indexOf('Ankle'))  // The verdict leads, above health.
  assert.match(require(file).default(sheetView({id:7,name:'Ann Able'},feeds),null),/Checking Moves/)
  assert.match(bare,/Two box lines needed/);assert.match(bare,/Schedule not captured/);assert.doesNotMatch(bare,/Eye test, not in decisions/)
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
})
