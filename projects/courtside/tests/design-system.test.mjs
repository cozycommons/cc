import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const root=new URL('../frontend/',import.meta.url)
test('P0 palette is bounded and primitives use only tokens',()=>{
 const tokens=fs.readFileSync(new URL('design/tokens.css',root),'utf8')
 assert.ok(new Set(tokens.match(/#[\da-f]{3,8}\b/gi)).size<=10)
 for(const name of ['ui/ui.css','ui/index.jsx','ui/Kit.jsx']){
  const source=fs.readFileSync(new URL(name,root),'utf8')
  assert.equal((source.match(/#[\da-f]{3,8}\b/gi)||[]).length,0,name)
 }
 for(const name of ['Card','SectionHead','Stat','TeamLogo','OddsBar','WinChart','ScorePath','DayBars','PlayerChip','Freshness','Blocked'])assert.match(fs.readFileSync(new URL('ui/index.jsx',root),'utf8'),new RegExp(`export function ${name}\\(`))
})
import {validTrend,thinTrend,pathReady,ageText,statusLabel,shortName} from '../frontend/ui/state.js'
test('chart inputs reject non-finite readings and isolated captures',()=>{
 assert.deepEqual(validTrend([{time:1,chance:null},{time:NaN,chance:30},{time:2,chance:101}]),[])
 assert.equal(pathReady([{ours:3,theirs:4}]),false)
 assert.equal(pathReady([{ours:3},{ours:null}]),false)
 assert.equal(pathReady([{ours:3},{ours:5}]),true)
 assert.equal(ageText(4320),'3d ago');assert.equal(ageText(0),'now');assert.equal(ageText(2),'2m ago');assert.equal(ageText(540),'9h ago')
})
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import path from 'node:path'
const require=createRequire(new URL('../frontend/package.json',import.meta.url))
test('primitives render loading, missing players, and invalid chart captures safely',()=>{
 const {buildSync}=require('esbuild')
 const result=buildSync({stdin:{contents:`import React from 'react';import {renderToStaticMarkup as render} from 'react-dom/server';import * as ui from './ui/index.jsx'; export default Object.fromEntries(['OddsBar','WinChart','ScorePath','DayBars','PlayerChip','Freshness','Stat'].map(name=>[name,render(React.createElement(ui[name],{loading:true}))]));export const missing=render(React.createElement(ui.PlayerChip));export const logo=render(React.createElement(ui.TeamLogo,{team:null}));export const invalid=render(React.createElement(ui.WinChart,{trend:[{time:1,chance:null},{time:2,chance:null}]}));`,resolveDir:new URL('../frontend/',import.meta.url).pathname,loader:'jsx'},bundle:true,platform:'node',format:'cjs',write:false,loader:{'.css':'empty'}})
 const dir=fs.mkdtempSync(path.join(tmpdir(),'courtside-primitives-')),file=path.join(dir,'bundle.cjs')
 fs.writeFileSync(file,result.outputFiles[0].text)
 try{const rendered=require(file);for(const html of Object.values(rendered.default)){assert.match(html,/Loading/);assert.doesNotMatch(html,/Blocked/)}assert.match(rendered.missing,/cs-blocked/);assert.match(rendered.invalid,/cs-blocked/);assert.match(rendered.logo,/Team/)}finally{fs.rmSync(dir,{recursive:true,force:true})}
})
test('long timelines thin to a readable line and keep the newest capture',()=>{
 const trend=Array.from({length:247},(_,i)=>({time:i*1000,chance:50}))
 const thin=thinTrend(trend,48);assert.ok(thin.length<=49);assert.equal(thin[0],trend[0]);assert.equal(thin.at(-1),trend.at(-1))
 assert.equal(thinTrend(trend.slice(0,5),48).length,5)
})
test('display thinning preserves marked captures in order without changing raw data',()=>{
 const trend=Array.from({length:247},(_,i)=>({time:i*1000,chance:i%100}))
 const original=structuredClone(trend),keep=[trend[1],trend[2],trend[88],trend[201]]
 for(const limit of [24,48]){
  const thin=thinTrend(trend,limit,keep)
  assert.ok(thin.length<=limit+1+keep.length)
  for(const point of [trend[0],...keep,trend.at(-1)])assert.ok(thin.includes(point))
  assert.ok(thin.every((p,i)=>i===0||p.time>thin[i-1].time))
 }
 assert.deepEqual(trend,original)
})
test('readable health labels and short names',()=>{
 assert.equal(statusLabel('DAY_TO_DAY'),'DTD');assert.equal(statusLabel('INJURY_RESERVE'),'IR');assert.equal(statusLabel('ACTIVE'),'');assert.equal(statusLabel('NEW_ENUM'),'new enum')
 assert.equal(shortName('Dejounte Murray'),'D. Murray');assert.equal(shortName('Mikel Brown Jr.'),'M. Brown Jr.');assert.equal(shortName('Nene'),'Nene')
})
test('migrated frontend stays within four CSS files and nine palette colors',()=>{
 const walk=(dir='')=>fs.readdirSync(new URL(dir||'.',root),{withFileTypes:true}).flatMap(e=>e.name.startsWith('.')||['node_modules','dist'].includes(e.name)?[]:e.isDirectory()?walk(`${dir}${e.name}/`):[`${dir}${e.name}`])
 const all=walk(),files=all.filter(f=>f.endsWith('.css'))
 assert.ok(files.length<=4,files.join(', '))
 const scripts=all.filter(f=>/\.(jsx|js)$/.test(f))
 for(const f of scripts)assert.equal((fs.readFileSync(new URL(f,root),'utf8').match(/#[\da-f]{3,8}\b/gi)||[]).length,0,f)
 const colors=new Set(files.flatMap(f=>fs.readFileSync(new URL(f,root),'utf8').match(/#[\da-f]{3,8}\b/gi)||[]))
 assert.ok(colors.size<=9,[...colors].join(', '))
})
