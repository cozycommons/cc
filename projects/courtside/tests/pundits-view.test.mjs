import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtemp,rm} from 'node:fs/promises'
import {fileURLToPath,pathToFileURL} from 'node:url'
const require=createRequire(new URL('../frontend/package.json',import.meta.url)),React=require('react'),{renderToStaticMarkup}=require('react-dom/server'),{build}=require('esbuild')
test('pundit panel is read-only and shows takes, gaps, scorecard and backlog',async()=>{
 const directory=await mkdtemp(fileURLToPath(new URL('../frontend/.pundits-test-',import.meta.url)))
 try{
  const outfile=`${directory}/view.mjs`
  await build({entryPoints:[fileURLToPath(new URL('../frontend/Pundits.jsx',import.meta.url))],outfile,bundle:true,platform:'node',format:'esm',packages:'external',loader:{'.css':'empty'}})
  const {PunditsView,interval}=await import(pathToFileURL(outfile))
  assert.ok(renderToStaticMarkup(React.createElement(PunditsView,{})).includes('Loading'))
  assert.ok(renderToStaticMarkup(React.createElement(PunditsView,{data:{}})).includes('Pundit takes unavailable'))
  const stats={n:4,players:3,mean:1.25,low:-0.5,high:3}
  const html=renderToStaticMarkup(React.createElement(PunditsView,{data:{
   recent:[{take_key:'k',creator:'League Winner Sports',source_labels:['AI-scripted','Aggregator'],player_name:'Ann Able',player_id:null,stance:'hold',reason:'Role holds.',url:'https://example.test',video_timestamp:'1:02',published_at:'2026-11-03T15:00:00Z',label:'ahead',filtered:'category-only',mechanisms:[{key:'role_minutes'}]}],
   coverage:[{source:'small-guy-tiktok',consecutive_misses:5,last_error:'yt-dlp-exit-1'},{source:'locked-on',consecutive_misses:0,extraction_failures:2,extraction_error:'media_error: yt-dlp-exit-1'}],
   spend_today:0.07,caps:{daily_usd:1,model:'claude-sonnet-5-5'},
   score_coverage:{after:{category_only:2},resolved_again:1,pool_relative_7d:4},
   scorecard:{'7':[{group:'creator',key:'Small Guy',detail:null,pool_relative_effect:stats,effect:{...stats,mean:-2.5}}],'14':[]},
   backlog:[{mechanism:'matchup',name:'Matchup',cited:2,ahead:2,evidence:stats,status:'collecting',proposed_stat:'Opponent FPTS',data_source:'Box scores'},{mechanism:'skill_film',cited:0}],
   params:{k_creator:20,owner_prior_ahead:.5,owner_prior_confirming:.1,cap:1.5},policy:['A sell/drop take never triggers a drop on its own.']}}))
  assert.ok(html.includes('Ann Able · unresolved')&&html.includes('League Winner Sports (AI-scripted, Aggregator)')&&html.includes('source 1:02'))
  assert.ok(html.includes('Coverage gap: small-guy-tiktok listing (yt-dlp-exit-1)'))
  assert.ok(html.includes('Coverage gap: locked-on extraction, 2 items (media_error: yt-dlp-exit-1)'))
  assert.ok(html.includes('$0.07 of $1.00'))
  assert.ok(html.includes('Filtered · category only')&&html.includes('2 category-only takes filtered'))
  assert.ok(html.indexOf('7d vs pool')<html.indexOf('7d projection miss')&&html.includes('-2.5 [-0.5, +3.0] · 3p'))
  assert.ok(html.includes(interval(stats))&&interval(stats)==='+1.3 [-0.5, +3.0] · 3p')
  assert.ok(!html.includes('skill_film')&&!html.includes('Hypothesis backlog'))
  assert.equal((html.match(/<button/g)||[]).length,0)
  const judged=renderToStaticMarkup(React.createElement(PunditsView,{data:{recent:[],coverage:[],judge:{status:'unproven, display only',spend_today:0.12,caps:{daily_usd:10,call_usd:0.1,models:{garbage_time:'claude-sonnet-5-5'}},
   scorecard:{garbage_time:{answers:3,scored:1,judge_error:0,baseline_error:1,beats_baseline:false}},recent:[{kind:'garbage_time',player:'Bo Bell',player_id:2,answer:'no',confidence:.7,evidence:'Close game until late.',answered_at:'x'}]}}}))
  assert.ok(judged.includes('Judge spend today $0.12 of $10.00')&&judged.includes('unproven, display only')&&judged.includes('Bo Bell · garbage time: <b>no</b> 70%'))
 }finally{await rm(directory,{recursive:true,force:true})}
})
