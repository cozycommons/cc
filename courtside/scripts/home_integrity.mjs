#!/usr/bin/env node
// GET-only inventory. JSON output is private and should stay outside the repository.
import {homeIntegrity,HOME_ENDPOINTS} from '../frontend/home-integrity.js'
const base=process.argv[2]||'http://127.0.0.1:4178'
const feeds=Object.fromEntries(await Promise.all(HOME_ENDPOINTS.map(async name=>{
 try{const response=await fetch(`${base}/api/${name}`,{signal:AbortSignal.timeout(60000)});if(!response.ok)throw Error(`HTTP ${response.status}`);return [name,await response.json()]}
 catch(error){return [name,{error:`API read failed: ${error.message}`}]} // No ESPN payload or credentials in errors.
})))
const result=homeIntegrity(feeds)
console.log(JSON.stringify(result,null,2));process.exitCode=result.score?1:0
