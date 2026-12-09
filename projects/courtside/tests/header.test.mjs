import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtemp,rm} from 'node:fs/promises'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {activeTab,indicator,pagerProgress} from '../frontend/nav-indicator.js'
const require=createRequire(new URL('../frontend/package.json',import.meta.url))
const React=require('react'),{renderToStaticMarkup}=require('react-dom/server'),{build}=require('esbuild')

const boxes=[{left:20,width:80},{left:100,width:60}]

test('pager progress is scroll over page width, clamped to the pages',()=>{
 assert.equal(pagerProgress(0,390,2),0);assert.equal(pagerProgress(195,390,2),.5);assert.equal(pagerProgress(390,390,2),1)
 assert.equal(pagerProgress(-40,390,2),0);assert.equal(pagerProgress(500,390,2),1)
 assert.equal(pagerProgress(100,0,2),0)
})

test('the underline slides and resizes between the tab boxes with the swipe',()=>{
 assert.deepEqual(indicator(0,boxes),boxes[0]);assert.deepEqual(indicator(1,boxes),boxes[1])
 assert.deepEqual(indicator(.5,boxes),{left:60,width:70})
 assert.deepEqual(indicator(.25,boxes),{left:40,width:75})
})

test('the tab text turns at the midpoint',()=>{
 assert.equal(activeTab(.49),0);assert.equal(activeTab(.5),1);assert.equal(activeTab(1),1)
})

test('our score and odds render in the header on every view',async()=>{
 const dir=await mkdtemp(fileURLToPath(new URL('../frontend/.header-test-',import.meta.url)))
 try{
  await build({entryPoints:[fileURLToPath(new URL('../frontend/Header.jsx',import.meta.url))],outfile:`${dir}/test.mjs`,bundle:true,platform:'node',format:'esm',packages:'external',loader:{'.css':'empty'}})
  const {HeaderBar}=await import(pathToFileURL(`${dir}/test.mjs`))
  const data={team_ids:[3,10],teams:['Us','Them'],scores:[705,660],days:[{chance:53}],league:[{ours:true,home:{id:3,name:'Us'},away:{id:10,name:'Them'}}]}
  for(const view of ['Home','League','Matchup','Settings','About']){
   const html=renderToStaticMarkup(React.createElement(HeaderBar,{view,data}))
   assert.match(html,/class="cs-scorebar"[^>]*href="#\/home"/,view)
   assert.match(html,/705.*660.*53%.*47%/,view)
  }
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(HeaderBar,{view:'League',data:null})),/cs-scorebar/)
 }finally{await rm(dir,{recursive:true,force:true})}
})
