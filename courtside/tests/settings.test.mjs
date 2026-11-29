import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtemp,rm} from 'node:fs/promises'
import {fileURLToPath,pathToFileURL} from 'node:url'
const require=createRequire(new URL('../frontend/package.json',import.meta.url)),React=require('react'),{renderToStaticMarkup}=require('react-dom/server'),{build}=require('esbuild')
test('settings loads safely and jobs allow only read-only run controls with tap timing detail',async()=>{
 const directory=await mkdtemp(fileURLToPath(new URL('../frontend/.settings-test-',import.meta.url)))
 try{
  const outfile=`${directory}/view.mjs`
  await build({entryPoints:[fileURLToPath(new URL('../frontend/Settings.jsx',import.meta.url))],outfile,bundle:true,platform:'node',format:'esm',packages:'external',loader:{'.css':'empty'}})
  const {SettingsView,Jobs}=await import(pathToFileURL(outfile))
  const loading=renderToStaticMarkup(React.createElement(SettingsView,{}));assert.ok(loading.includes('Loading'))
  const html=renderToStaticMarkup(React.createElement(Jobs,{data:{as_of:new Date().toISOString(),connected:true,jobs:[{name:'radar',kind:'server',read_only:true,result:'Done'},{name:'auto-lineup',kind:'launchd',read_only:false,result:'Unverified'}],roster_event:{cooldown_seconds:120,max_attempts:3}}}))
  assert.equal((html.match(/<button/g)||[]).length,1)
  assert.ok(!html.includes('Roster changed'))
  const malformed=renderToStaticMarkup(React.createElement(Jobs,{data:{}}));assert.ok(malformed.includes('Job status unavailable'))
 }finally{await rm(directory,{recursive:true,force:true})}
})
