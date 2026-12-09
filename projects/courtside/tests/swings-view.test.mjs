import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {annotationSwings,seasonHighlights,swingSummary} from '../frontend/swing-view.js'
import {thinTrend} from '../frontend/ui/state.js'
import {linePoints} from '../frontend/matchup-navigation.js'
import {contractErrors} from '../frontend/simulation-contract.js'
const swing=(delta=10,kind='news',hour=12)=>({primary:kind,captured_at:`2026-10-31T${hour}:00:00Z`,previous_at:'2026-10-31T11:00:00Z',scoring_date:'2026-10-31',chance_before:40,chance:40+delta,chance_delta_pp:delta,bundled:false,matchup_id:2,causes:[{kind,side:0,points:20,name:'A Player',change:'Entered forecast'}],contributions:Object.fromEntries(['news','move','scoring','clock','lineup_or_availability'].map(k=>[k,k===kind?[20,0]:[0,0]])),decision_value:null})
test('annotations select news/moves of at least 10 pp, biggest first, four per chart',()=>{
 const rows=[swing(6),swing(20,'move',13),swing(-15,'news',14),swing(9,'news',15),swing(40,'scoring',16),swing(30,'clock',17),swing(30,'lineup_or_availability',18),swing(10),swing(-19),{...swing(13),captured_at:'2026-11-01T01:00:00Z'}]
 assert.deepEqual(annotationSwings(rows).map(s=>s.chance_delta_pp),[20,-19,-15,13])
 assert.equal(rows.length,10)
 assert.deepEqual(annotationSwings([swing(10),swing(-10),swing(9.9)]).map(s=>s.chance_delta_pp),[10,-10])
})
test('summaries name the change, deduplicate dates and strip name suffixes',()=>{
 const news={...swing(),causes:[{kind:'news',name:'Dejounte Murray',status_after:'OUT',change:'Left forecast'},{kind:'news',name:'Dejounte Murray',status_after:'OUT'},{kind:'clock',name:'Other Player'}]}
 assert.equal(swingSummary(news),'Murray OUT')
 const move={...swing(29,'move'),causes:[{kind:'move',name:'Keaton Wagler',change:'Entered forecast'},{kind:'move',name:'Mikel Brown Jr.',change:'Entered forecast'},{kind:'move',name:'Mikel Brown Jr.',change:'Entered forecast'}]}
 assert.equal(swingSummary(move),'Wagler, Brown added')
 assert.equal(swingSummary({...move,causes:[{kind:'move',name:'A Player',change:'Left forecast'},{kind:'move',name:'B Other',change:'Lineup moved'}]}),'Player dropped · Other moved')
})
test('season highlights rank decision value independently of observed odds swing',()=>{
 const rows=[swing(10),{...swing(5,'move'),decision_value:{chance_delta_pp:20}},{...swing(30,'move'),decision_value:{blocked_reason:'Missing'}}]
 assert.deepEqual(seasonHighlights(rows).biggest.map(s=>s.chance_delta_pp),[30,10,5])
 assert.equal(seasonHighlights(rows).decisions[0].decision_value.chance_delta_pp,20)
})
test('swing contract is optional for old payloads and checks additions',()=>{
 const fixture=JSON.parse(fs.readFileSync(new URL('./fixtures/simulation-dashboard.json',import.meta.url),'utf8'))
 assert.deepEqual(contractErrors(fixture),[])
 fixture.swings=[swing()];assert.deepEqual(contractErrors(fixture),[])
 fixture.swings[0].causes[0].side=3;assert.ok(contractErrors(fixture).some(e=>e.includes('causes')))
 fixture.swings[0].causes=[null];assert.ok(contractErrors(fixture).some(e=>e.includes('causes')))
 fixture.swings=null;assert.ok(contractErrors(fixture).some(e=>e.includes('swings')))
})
const require=createRequire(new URL('../frontend/package.json',import.meta.url))
test('chart thins drawn paths, keeps marked captures and scrubs every raw capture',()=>{
 const {buildSync}=require('esbuild')
 const trend=Array.from({length:170},(_,i)=>({time:Date.parse('2026-10-31T11:00:00Z')+i*60000,chance:40+i%20,date:'2026-10-31'}))
 const result=buildSync({stdin:{contents:`import React from 'react';import {renderToStaticMarkup as render} from 'react-dom/server';import {WinChart} from './ui/index.jsx';import {SwingItem,SwingList} from './Swings.jsx';const s=${JSON.stringify(swing())};export const chart=render(<WinChart trend={${JSON.stringify(trend)}} swings={[s]}/>);export const compact=render(<WinChart compact trend={${JSON.stringify(trend)}}/>);export const item=render(<SwingItem swing={{...s,bundled:true,decision_value:{label:'Uncalibrated estimate',chance_delta_pp:7,mc_se_pp:.2,basis:'Frozen selections'}}}/>);export const list=render(<SwingList swings={[s]}/>);`,resolveDir:new URL('../frontend/',import.meta.url).pathname,loader:'jsx'},bundle:true,platform:'node',format:'cjs',write:false,loader:{'.css':'empty'}})
 const dir=fs.mkdtempSync(path.join(tmpdir(),'courtside-swings-')),file=path.join(dir,'bundle.cjs');fs.writeFileSync(file,result.outputFiles[0].text)
 try{const html=require(file);assert.doesNotMatch(html.chart,/Open all swings/);assert.match(html.chart,/aria-pressed="false"/);assert.match(html.chart,/cs-swing-marker--news/);assert.match(html.chart,/<span aria-hidden="true"><\/span>/);assert.match(html.chart,/aria-valuemax="169"/);assert.equal((html.chart.match(/<polyline/g)||[]).length,2);
 const drawn=html.chart.match(/<polyline[^>]*points="([^"]+)"/)[1]
 assert.equal(drawn,linePoints(thinTrend(trend,48,[trend[60]])))
 assert.ok(drawn.split(' ').length<trend.length)
 assert.equal(html.compact.match(/<polyline[^>]*points="([^"]+)"/)[1],linePoints(thinTrend(trend,24)))
 // Near 50% the logos nudge apart; ours (49%) stays below the midline, beside its own line.
 assert.deepEqual([...html.compact.matchAll(/class="cs-end" style="left:100%;top:([\d.]+)%"/g)].map(m=>m[1]),['58','42'])
 assert.ok(drawn.split(' ').includes(`${60/169*100},${100-trend[60].chance}`));assert.match(html.item,/Uncalibrated estimate/);assert.match(html.item,/bundled/);assert.match(html.list,/Big swings · 1/);assert.doesNotMatch(html.list,/<details[^>]*open/);}finally{fs.rmSync(dir,{recursive:true,force:true})}
})
