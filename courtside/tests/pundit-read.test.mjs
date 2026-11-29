import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtemp,rm} from 'node:fs/promises'
import {fileURLToPath,pathToFileURL} from 'node:url'
const require=createRequire(new URL('../frontend/package.json',import.meta.url)),React=require('react'),{renderToStaticMarkup}=require('react-dom/server'),{build}=require('esbuild')
test('pundit read renders one row per player with verdict, bar and our value, and hides prose until tapped',async()=>{
 const directory=await mkdtemp(fileURLToPath(new URL('../frontend/.pundit-read-test-',import.meta.url)))
 try{
  const outfile=`${directory}/view.mjs`
  await build({entryPoints:[fileURLToPath(new URL('../frontend/PunditsPage.jsx',import.meta.url))],outfile,bundle:true,platform:'node',format:'esm',packages:'external',loader:{'.css':'empty'}})
  const {PunditRead}=await import(pathToFileURL(outfile))
  const take=(id,player,stance,where)=>({player_id:id,player,stance,where,reason:'Long paraphrase.'})
  const html=renderToStaticMarkup(React.createElement(PunditRead,{data:{
   items:[{creator:'A',published_at:'2026-11-22T10:00Z',url:'https://youtu.be/a',takes:[take(1,'Neemias Queta','stream','available'),take(2,'Max Strus','sell','ours')]},
          {creator:'B',published_at:'2026-11-22T09:00Z',url:'https://youtu.be/b',takes:[take(1,'Neemias Queta','add','available')]}],
   rankings:{groups:[{players:[{id:1,corrected:29.2}]}]}}}))
  assert.ok(html.includes('2 creators · 2 videos · 4 days'))
  assert.ok(html.indexOf('Our roster')<html.indexOf('Available'))
  assert.ok(html.includes('value 29.2/g')&&html.includes('>Add<')&&html.includes('>Sell<'))
  assert.ok(html.includes('<details')&&html.includes('Long paraphrase.'))
 }finally{await rm(directory,{recursive:true,force:true})}
})
