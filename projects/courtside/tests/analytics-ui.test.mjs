import {corrected,twoStarts,withPath} from './fixtures/swap-evidence.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtemp,rm} from 'node:fs/promises'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {fantasy} from '../frontend/analytics-format.js'
// Clocks read in the viewer's zone; pin one off Pacific so the PT hints show on any machine.
process.env.TZ='America/New_York'
import {ownMatchupTeams} from '../frontend/league-view.js'
import {estimateTimeline} from '../frontend/week-view.js'
const require=createRequire(new URL('../frontend/package.json',import.meta.url))
const React=require('react'), {renderToStaticMarkup}=require('react-dom/server'), {build}=require('esbuild')

test('shared fantasy formatting never invents missing values',()=>{
  assert.equal(fantasy(36),'36.0');assert.equal(fantasy(null),'—');assert.equal(fantasy(NaN),'—')
})

async function rendered(entry, run) {
  const dir=await mkdtemp(fileURLToPath(new URL('../frontend/.analytics-test-',import.meta.url)))
  try {
    await build({entryPoints:[fileURLToPath(new URL(`../frontend/${entry}.jsx`,import.meta.url))],outfile:`${dir}/test.mjs`,bundle:true,platform:'node',format:'esm',packages:'external',loader:{'.css':'empty'}})
    await run(await import(pathToFileURL(`${dir}/test.mjs`)))
  }finally{await rm(dir,{recursive:true,force:true})}
}
test('stream backups show exact replacement paths and distinguish incomplete evaluation from holding',async()=>{
 await rendered('Plan',async({Backups})=>{
  const value={target:'Scoot Henderson',rival_adds_24h:5,interest:{label:'rising'},rows:[
   {add_id:2,credited_games:['2026-11-16','2026-11-17'],add:'Backup Guard',drop:'Stream Spot',date:'2026-11-16',gain:12.3,truncated:true,
    steps:[twoStarts({date:'2026-11-16',add:'Backup Guard',add_id:2,drop:'Stream Spot',drop_id:1})]}],
   reason:'Sensitivity incomplete within node budget.',stress_reason:'No conditional target.'}
  const html=renderToStaticMarkup(React.createElement(Backups,{value,radar:{basis_values:corrected(2)}}))
  assert.match(html,/If Scoot Henderson is taken/);assert.match(html,/rising interest/)
  assert.match(html,/Backup Guard/);assert.match(html,/Stream Spot/)
  assert.match(html,/fresh review and yes required/);assert.match(html,/search incomplete/)
  assert.match(html,/Whole-path gains vs holding/);assert.match(html,/not an automatic replacement/)
  const unknown=renderToStaticMarkup(React.createElement(Backups,{value:{...value,rows:[]}}))
  assert.match(unknown,/0 backups/);assert.match(unknown,/incomplete within node budget/)
  assert.doesNotMatch(unknown,/No move left|nothing more to do/)
 })
})
test('own summary reorders captured logos by team ID and preserves v1/v2 scenario language',async()=>{
  const data={version:'scenario-v2',captured_at:'2026-10-29T18:00:00Z',team_ids:[3,10],teams:['Us','Them'],days:[{chance:70}],league:[{ours:true,home:{id:10,name:'Them'},away:{id:3,name:'Us',logo:'https://g.espncdn.com/logo.png'}}]}
  assert.equal(ownMatchupTeams(data)[0].id,3)
  const timeline=estimateTimeline({captures:[{captured_at:'2026-10-29T17:00:00Z',scoring_date:'2026-10-29',chance:65,low:50,high:75,version:'scenario-v1'},{captured_at:'2026-10-29T18:00:00Z',scoring_date:'2026-10-29',chance:70,low:45,high:80,version:'scenario-v2'}]})
  assert.equal(timeline[0].version,'scenario-v1');assert.equal(timeline[1].version,'scenario-v2')
  assert.deepEqual(timeline[1].band,[45,80])
  await rendered('MatchupDetail',({Hero})=>{
    for(const [version,tag] of [['scenario-v1','public v1 basis'],['scenario-v2','Courtside v2 (health-adjusted)']]){
      const html=renderToStaticMarkup(React.createElement(Hero,{data:{...data,version}}))
      for(const text of ['70%','30%',tag])assert.ok(html.includes(text),text)
    }
    assert.ok(!renderToStaticMarkup(React.createElement(Hero,{data:{...data,days:[{chance:null}]}})).includes('100.0%'))
  })
  await rendered('ui/index',({TeamLogo})=>{
    assert.ok(!renderToStaticMarkup(React.createElement(TeamLogo,{team:{name:'Us',logo:'https://arbitrary.invalid/image.png'}})).includes('arbitrary.invalid'))
  })
})

test('dropped players remain on past-day boards',async()=>{
  const performance=[{date:'2026-10-26',state:'final',actual:[36,20],players:[[{id:99,name:'Daniel Gafford',actual:36,expected:30}],[]]}]
  await rendered('MatchupDetail',({Daily})=>{
    const html=renderToStaticMarkup(React.createElement(Daily,{data:{date:'2026-10-27',teams:['Us','Them'],team_ids:[1,2],performance}}))
    assert.ok(html.includes('D. Gafford'));assert.ok(html.includes('+6.0'))
    assert.ok(!html.includes('+36.0'),'an unknown day expectation must not read as a gain')
  })
})

test('SeasonRace renders before its first fetch',async()=>{
  await rendered('SeasonRace',({default:Season})=>{
    assert.match(renderToStaticMarkup(React.createElement(Season)),/aria-label="Loading"/)
  })
})

test('stream moves render role evidence for each pair add, flags only signals and escapes feed text',async()=>{
 const now=Date.parse('2026-11-01T12:00:00Z'),role=(status,name)=>({status,game_date:'2026-11-01',positions:[{position:'PG',rank:2}],games:[{date:'2026-11-01',ahead:[{id:9,short_name:name,status:status==='opening'?'out':'questionable',directly_ahead:true}]}]})
 const player=(id,name,status,teammate)=>({id,name,injury:'ACTIVE',role_context:role(status,teammate)})
 const row={kind:'pair',adds:[player(1,'Melton','opening','S. Curry'),player(2,'LaRavia','role_dependent','<script>Williams</script>')],drops:[{id:3,name:'Drop A'},{id:4,name:'Drop B'}],gain:10,matchup_gain:8,after_matchup_gain:2,acquisitions:2,assessment:{chance_delta_pp:1},depth_change:1,depth_value:2}
 const data={basis_values:corrected(1,2),as_of:new Date(now).toISOString(),rules:{remaining_matchup:2},pickup_assessment:{version:'schedule-swap-v2',baseline:{depth_value:1},candidates:[withPath(row)]}}
 await rendered('Moves',({StreamMoves})=>{
  const html=renderToStaticMarkup(React.createElement(StreamMoves,{data,now}))
  for(const text of ['Opening','Role depends','S. Curry out','&lt;script&gt;Williams&lt;/script&gt;','No projection boost'])assert.ok(html.includes(text),text)
  assert.doesNotMatch(html,/<script/i)
  assert.equal((html.match(/class="cs-chip cs-role-flag"/g)||[]).length,2)
  row.adds[0].role_context.status='stable';row.adds[1].role_context.status='unknown'
  const quiet=renderToStaticMarkup(React.createElement(StreamMoves,{data,now}))
  assert.doesNotMatch(quiet,/cs-role-flag/);assert.match(quiet,/Role unavailable/)
 })
})

test('the best stream swap leads; the rest of the ranking opens in one sheet, each naming its drops',async()=>{
 const now=Date.parse('2026-11-01T12:00:00Z'),swap=(add,drop,gain)=>({kind:'single',adds:[{id:add,name:`Add ${add}`,injury:'ACTIVE'}],drops:[{id:drop,name:`Drop ${drop}`}],gain,matchup_gain:gain,after_matchup_gain:0,acquisitions:1,assessment:{chance_delta_pp:gain/3},depth_change:0,depth_value:0})
 const data={basis_values:corrected(1,2,3),as_of:new Date(now).toISOString(),rules:{remaining_matchup:3},pickup_assessment:{version:'schedule-swap-v2',baseline:{depth_value:0},candidates:[swap(1,11,9),swap(2,12,6),swap(3,11,3)].map(withPath)}}
 await rendered('Moves',({StreamMoves})=>{
  const html=renderToStaticMarkup(React.createElement(StreamMoves,{data,now})),sheet=html.indexOf('<dialog')
  assert.ok(sheet>0&&html.indexOf('Add 1')<html.indexOf('Other pickups')&&html.indexOf('Other pickups')<sheet,'the best swap sits above the sheet row')
  assert.ok(html.indexOf('Add 2')>sheet&&html.indexOf('Add 3')>sheet,'the rest open in the sheet')
  assert.equal((html.match(/>Drop 11, add</g)||[]).length,2,'every row names its own drop')
  assert.match(html,/>\+3\.0%</)
 })
})

test('stream moves show the blocked planner reason and omit unverified legacy swaps',async()=>{
 const now=Date.parse('2026-11-03T12:00:00Z')
 const data={as_of:new Date(now).toISOString(),rules:{remaining_matchup:null},
  add_plan:{status:'blocked',blocked_reason:'Counter unverified'},
  pickup_assessment:{version:'schedule-swap-v2',blocked_reason:'Counter unverified',candidates:[]},
  market:{candidates:[{gain:10,add:{id:1,name:'Legacy Target',injury:'ACTIVE'},drop:{id:2,name:'Incumbent'},assessment:{points_delta:10}}]}}
 await rendered('Moves',({StreamMoves})=>{
  const render=()=>renderToStaticMarkup(React.createElement(StreamMoves,{data,now}))
  const html=render()
  for(const text of ['Pickup planner blocked: Counter unverified','Legacy market','Owner yes required'])assert.ok(html.includes(text),text)
  assert.doesNotMatch(html,/Legacy Target|Shadow decision support|cs-streams--shadow/)
  data.stale=true
  assert.doesNotMatch(render(),/Legacy Target/)
 })
})

test('non-owner matchup detail keeps public labels, daily expectations, and selectable history',async()=>{
 const data={date:'2026-10-29',captured_at:'2026-10-29T18:00:00Z',matchup_id:2,league:[{home:{id:5,name:'Oak'},away:{id:8,name:'Elm'},scores:[36,29],projected_totals:[90,95],chance:45,history:[{date:'2026-10-28',actual:[36,29],expected:[30,20],expectation_basis:'frozen_counting_starters',games:[1,1],players:[[{id:99,name:'Departed Player',points:36,expected:30,pregame:true}],[{id:98,name:'Other Player',points:29,expected:20}]]}],days:[{date:'2026-10-29',state:'projected',expected:[12,13],games:[1,1]}]}]}
 await rendered('MatchupDetail',({MatchupContent})=>{
  const html=renderToStaticMarkup(React.createElement(MatchupContent,{data,week:2,matchupKey:'5-8'}))
  assert.match(html,/D\. Player|Departed Player/);assert.match(html,/Oak 36 \/ 30 exp\./);assert.match(html,/<b[^>]*><small>12<\/small><\/b>/)
  assert.match(html,/aria-label="Daily points/)
  assert.doesNotMatch(html,/>You</);assert.doesNotMatch(html,/>Opponent</)
  assert.doesNotMatch(html,/>Games</)
 })
})

test('private season headlines season-v2.1 and collapses the previous forecast',async()=>{
 await rendered('SeasonRace',({SeasonRaceContent})=>{
  const previous={id:1,name:'A <private> team',expected_wins:11.1,playoff_pct:44,title_pct:10,record_now:[2,1],place_pct:[10,90]}
  const forecast={version:'season-v2.1',label:'Season v2.1',fallback:false,range_label:'80% range of final wins',
   four_week:{matchups:[{week:3,opponent_id:1,win_pct:61},{week:4,opponent_id:1,win_pct:40}],expected_wins:1.4},
   teams:[{...previous,expected_wins:12.3,wins_range_80:[9,15],playoff_pct:75,title_pct:22}]}
  const data={captured_at:'now',roster_version:'r1',our_team_id:1,modes:{balanced:{teams:[previous]}},forecast}
  const html=renderToStaticMarkup(React.createElement(SeasonRaceContent,{data}))
  assert.match(html,/Season v2\.1/)
  assert.match(html,/Next 2 matchups: about 1\.4 wins for us/);assert.match(html,/>Playoff chances</)
  assert.ok(html.includes('12.3')&&html.includes('9–15')&&html.includes('22%'))
  assert.ok(html.indexOf('12.3')<html.indexOf('Season v1 (previous)'))
  assert.match(html,/<b>Older forecast<\/b>/)
  assert.ok(html.includes('11.1')&&html.includes('44%'))
  assert.ok(html.includes('A &lt;private&gt; team'))
  assert.doesNotMatch(html,/Changed assumptions|not validated|fallback/)
  for(const reason of ['Rolled back by the owner to season-v1.','season-v2.1 scale file missing for this capture.']){
   const fallback=renderToStaticMarkup(React.createElement(SeasonRaceContent,{data:{...data,forecast:{version:'season-v1',label:'Season v1',fallback:true,reason}}}))
   assert.ok(fallback.includes(`Season v1 fallback · ${reason}`))
   assert.ok(fallback.includes('11.1')&&fallback.includes('44%'))
   assert.doesNotMatch(fallback,/12.3|Season v1 \(previous\)|Season v2\.1</)
  }
 })
})

test('Home reads as one story: Today, then Risks, then Moves; the hold list is a row at the foot',async()=>{
 await rendered('Home',({default:Home})=>{
  const html=renderToStaticMarkup(React.createElement(Home))
  const at=text=>{const i=html.indexOf(text);assert.ok(i>=0,text);return i}
  assert.ok(at('>Today<')<at('>Lineup<'));assert.ok(at('>Lineup<')<at('>Risks<'));assert.ok(at('>Risks<')<at('>Moves<'))
  assert.ok(at('>Moves<')<at('Trade ideas'));assert.doesNotMatch(html,/Pickups this week/,'the stream ranking is no parallel block in the story')
  assert.doesNotMatch(html,/keep this roster/,'no stream rows yet, so no 0 / 0 pp baseline');assert.ok(at('Players we keep')>at('Trade ideas'),'the hold list stays one tap away')
  assert.doesNotMatch(html,/cs-tabs/,'the pool stays collapsed under Moves, not a tab');assert.ok(at('<b>Free agents</b>')>at('Trade ideas'),'the pool is a row at the foot of Moves')
 })
})

test('trade rows keep us on Courtside, them on ESPN, and preload the workbench only when opened',async()=>{
 await rendered('Trades',({SendOutTrade})=>{
  const trade={shape:'2-for-1',partner_team_name:'Partner',partner_team_id:4,give:[{id:1,name:'A'},{id:2,name:'B'}],get:[{id:3,name:'C'}],our_public_gain:30,our_private_gain:12,partner_public_gain:5,partner_perceived_gain:6,
   stream_slot:{model:'bounded-stream-v1',player:{id:5,name:'S'},starter_games:2},private_odds:{our_before:40,our_after:45,partner_before:20,partner_after:21}}
  const html=renderToStaticMarkup(React.createElement(SendOutTrade,{trade,forecast:'Season v2.1',eye:{players:{3:{takes:[{creator:'Small Guy',stance:'buy',label:'ahead',reason:'Role.'}]}}}}))
  assert.match(html,/<b title="Our Courtside points per week">\+12\.0<\/b>/)
  assert.match(html,/title="Their ESPN points per week">\+5\.0</)
  assert.match(html,/2- and 3-for-1s are undercounted/)
  assert.match(html,/Courtside \(Season v2\.1\) · Ours 40%→45%/)
  assert.match(html,/Eye test, not in decisions.*<b>C<\/b><span class="cs-block">Small Guy/,'lines group under the player name')
  assert.match(html,/<summary>Try a variant<\/summary><\/details>/)
 })
})

test('today shows — for players with no game or out, labels the projection basis and keeps weekly games',async()=>{
 await rendered('Roster',({Lineup,PlayerDetail})=>{
  const g={state:'pre',opponent:'MIN',start:'2026-11-05T01:30Z'}
  const today={fetched_at:new Date().toISOString(),recommendations:[],conflicts:[],players:[
   {id:1,name:'Plays',slot:'PG',starter:true,game:g,injury:'ACTIVE',target:'PG',projection:41.5,projection_source:'season_projection_average'},
   {id:2,name:'Idle',slot:'C',starter:true,game:null,injury:'ACTIVE',target:'C',projection:28.5,projection_source:'season_projection_average'},
   {id:3,name:'Hurt',slot:'IR',starter:false,game:g,injury:'OUT',target:'IR',projection:29.3,projection_source:'season_projection_average'}]}
  const html=renderToStaticMarkup(React.createElement(Lineup,{today,radar:{roster_review:[]}}))
  assert.ok(html.includes('41.5'));assert.ok(!html.includes('28.5'));assert.ok(!html.includes('29.3'))
  assert.match(html,/title="No game today">—</);assert.match(html,/title="OUT today">—</)
  assert.match(html,/before tip \(muted\), the lineup engine&#x27;s ESPN season projection per game/,'the basis rides on the Today header')
  const detail=renderToStaticMarkup(React.createElement(PlayerDetail,{player:{name:'A',health:'ACTIVE',schedule_context:{this_week:{games:2},next_week:{games:4}}}}))
  assert.ok(detail.includes('2 games left this week · 4 next week'))
 })
})

test('trades with the same partner and players back merge; the best leads and offers stay their own rows',async()=>{
 const {tradeMoveRows}=await import('../frontend/trades-view.js')
 const p=id=>({id,name:`P${id}`}),row=(partner,give,get,gain)=>({partner_team_id:partner,give:give.map(p),get:get.map(p),our_private_gain:gain,partner_public_gain:3,partner_perceived_gain:2})
 const data={send_out_trades:[row(11,[1,2],[9],80),row(11,[2,3],[9],75),row(4,[4,2],[7,8],65),row(4,[5,2],[6,7],64),row(11,[1],[8],60)]}
 const {rows}=tradeMoveRows(data)
 assert.deepEqual(rows.map(r=>[r.trade.our_private_gain,r.variants.map(v=>v.trade.our_private_gain)]),[[80,[75]],[65,[]],[64,[]],[60,[]]],'a different target or partner stays a separate move')
 await rendered('Trades',({TradeMoves})=>{
  const html=renderToStaticMarkup(React.createElement(TradeMoves,{data}))
  assert.match(html,/for P1 \+ P2 · 1 other way</);assert.match(html,/Other ways to get P9<\/b>.*\+75\.0/)
 })
})

test('acceptance estimates provide context and a trade the partner loses on is not shown',async()=>{
 const {tradeMoveRows}=await import('../frontend/trades-view.js')
 const p=(id,name=`P${id}`)=>({id,name}),est=(label,summary)=>({version:'acceptance-v1',label,summary,unvalidated:true})
 const wemby={partner_team_id:11,partner_team_name:'a rival',give:[p(1,'Draymond Green'),p(2,'Jalen Johnson')],get:[p(9,'Victor Wembanyama')],our_private_gain:74.2,partner_public_gain:11,partner_perceived_gain:8.8,partner_playoff_loss:{pp:12,basis:'private'},acceptance_estimate:est('long shot','They give the best player (Victor Wembanyama); needs an overpay; they get 42% of the market value they give')}
 const fair={partner_team_id:4,give:[p(2)],get:[p(5)],our_private_gain:40,partner_public_gain:3,partner_perceived_gain:2,acceptance_estimate:est('plausible','They get the best player (P2); they get 105% of the market value they give')}
 const sure={partner_team_id:5,give:[p(3)],get:[p(6)],our_private_gain:50,partner_public_gain:3,partner_perceived_gain:2,acceptance_estimate:{...est('likely','They get the best player (P3)'),partner_gets:12,partner_gives:6,ratio:2,plausible_bar:1,likely_bar:1.15,fills_need:['C'],pieces:[{id:3,side:'give',value:12},{id:6,side:'get',value:6}]}}
 const data={send_out_trades:[wemby,fair,sure],edge_trades:[wemby]}
 const shown=tradeMoveRows(data)
 assert.deepEqual(shown.rows.map(r=>r.trade.our_private_gain),[50,40,74.2])
 await rendered('Trades',({TradeMoves})=>{
  const html=renderToStaticMarkup(React.createElement(TradeMoves,{data}))
  // Owner 2026-11-21: a long shot that costs the partner playoff odds is cut from Moves, not flagged.
  assert.doesNotMatch(html,/Wembanyama/)
  // The value balance replaces the sentence: bars, ticks, three filled dots, the ratio and the need tag.
  assert.doesNotMatch(html,/Would they accept/);assert.match(html,/cs-vb-seg--give" style="width:100%" title="P3 · 12/)
  assert.doesNotMatch(html.match(/<summary>.*?<\/summary>/)?.[0]||'',/cs-vb|cs-trade-axes/)
  assert.match(html,/<\/summary><div class="cs-reveal"><span class="cs-vb">/)
  assert.match(html,/cs-vb-seg--get" style="width:50%"/);assert.match(html,/cs-vb-tick--likely" style="left:57\.49/)
  assert.equal((html.match(/cs-vb-dot cs-vb-dot--full/g)||[]).length,3);assert.match(html,/2\.00×.*Fills C/)
 })
})

test('ideas whose odds do not rise rank below the rest, chip kept; trade axes name their columns once per side',async()=>{
 const {tradeMoveRows,tradeGate}=await import('../frontend/trades-view.js')
 const p=id=>({id,name:`P${id}`}),flat={partner_team_id:1,give:[p(1)],get:[p(2)],our_private_gain:31.2,partner_public_gain:3,partner_perceived_gain:2,private_odds:{our_before:40,our_after:40}}
 const up={partner_team_id:2,give:[p(3),p(4)],get:[p(5),p(6)],our_private_gain:12,partner_public_gain:3,partner_perceived_gain:2,private_odds:{our_before:40,our_after:44}}
 const {rows}=tradeMoveRows({send_out_trades:[flat,up]})
 assert.deepEqual(rows.map(r=>r.trade.our_private_gain),[12,31.2]);assert.equal(tradeGate(rows[1].trade).label,'Odds ↓')
 await rendered('Trades',({SendOutTrade})=>{
  const html=renderToStaticMarkup(React.createElement(SendOutTrade,{trade:up}))
  assert.equal((html.match(/cs-axes-header/g)||[]).length,2,'one header per side')
  assert.equal((html.match(/>Frg</g)||[]).length,2,'labels once per side, not per player')
  assert.equal((html.match(/class="cs-axis-bar/g)||[]).length,4*7,'every player still draws seven bars')
 })
})

test('trades sending the same players to the same partner merge too; offers stay their own rows',async()=>{
 const {tradeMoveRows}=await import('../frontend/trades-view.js')
 const p=id=>({id,name:`P${id}`}),now=Date.parse('2026-11-04T12:00:00Z'),row=(partner,give,get,gain)=>({partner_team_id:partner,partner_team_name:`Team ${partner}`,give:give.map(p),get:get.map(p),our_private_gain:gain,partner_public_gain:3,partner_perceived_gain:2})
 const data={send_out_trades:[row(11,[1,2],[7],70),row(11,[2,1],[8],90),row(4,[1,2],[7],60),row(11,[1],[5],40)],
  incoming_offers:[{id:'a',partner_team_id:11,give:[p(1),p(2)],get:[p(6)],private_gain:30,partner_public_gain:9}]}
 const {rows}=tradeMoveRows(data,now)
 assert.deepEqual(rows.map(r=>r.offer?`offer ${r.offer.id}`:[r.trade.our_private_gain,r.variants.map(v=>v.trade.our_private_gain)]),[[90,[70]],[60,[]],[40,[]],'offer a'],'the best leads; another partner, another give set and the pending offer stay separate')
 await rendered('Trades',({TradeMoves})=>{
  const html=renderToStaticMarkup(React.createElement(TradeMoves,{data:{...data,incoming_offers:[]},now}))
  assert.match(html,/Team 11 · 1 other way</);assert.match(html,/Other ways to trade P2 \+ P1<\/b>/)
 })
})

test('offers rank with the board on our gain, replace the same package, and an errored check reads unknown',async()=>{
 const {tradeMoveRows}=await import('../frontend/trades-view.js')
 const p=id=>({id,name:`P${id}`}),now=Date.parse('2026-11-04T12:00:00Z')
 const trade={partner_team_id:2,give:[p(1)],get:[p(9)],our_private_gain:80,partner_public_gain:3,partner_perceived_gain:2}
 const same={partner_team_id:4,give:[p(5)],get:[p(6)],our_private_gain:20,partner_public_gain:3,partner_perceived_gain:2}
 const data={send_out_trades:[trade,same],incoming_offers:[{id:'a',partner_team_id:3,give:[p(2)],get:[p(7)],private_gain:-5,partner_public_gain:9},{id:'b',partner_team_id:4,give:[p(5)],get:[p(6)],private_gain:19,partner_public_gain:3}]}
 const {rows,offers}=tradeMoveRows(data,now)
 assert.deepEqual(rows.map(r=>r.offer?`offer ${r.offer.id}`:`trade ${r.trade.our_private_gain}`),['trade 80','offer b','offer a'])
 assert.equal(rows[1].trade,same,'the merged offer keeps the board row');assert.equal(offers,2)
 assert.equal(tradeMoveRows(data,now,{offers:false}).offers,null)
 const stale=tradeMoveRows({...data,incoming_stale:true},now)
 assert.equal(stale.offers,null)
 assert.ok(stale.rows.every(r=>!r.offer),'an old offer check cannot establish what is still pending')
 await rendered('Trades',({TradeMoves})=>{
  const html=renderToStaticMarkup(React.createElement(TradeMoves,{data:{...data,incoming_error:'ESPN timeout',incoming_checked_at:new Date(now).toISOString()},now}))
  assert.match(html,/title="ESPN timeout">Offers unknown</)
  const missing=renderToStaticMarkup(React.createElement(TradeMoves,{data:{...data,incoming_error:'ESPN did not return a pending-transaction list'},now}))
  assert.match(missing,/Offers unknown \(ESPN coverage\)/)
  assert.doesNotMatch(missing,/No offers waiting/)
  assert.doesNotMatch(html,/Pending</)
  const ok=renderToStaticMarkup(React.createElement(TradeMoves,{data,now}))
  assert.ok(ok.indexOf('+80.0')<ok.indexOf('-5.0'));assert.match(ok,/Pending</);assert.match(ok,/same package/)
  assert.equal((ok.match(/<summary>Try a variant<\/summary>/g)||[]).length,3,'every offer and trade row keeps a workbench')
  assert.equal((ok.match(/for P5/g)||[]).length,1,'one row per package')
 })
 await rendered('Trades',({TradeSearch})=>{
  const allMatched={send_out_trades:[{partner_team_id:4,give:[p(5)],get:[p(6)],our_private_gain:20,partner_public_gain:3,partner_perceived_gain:2}],incoming_offers:[{id:'b',partner_team_id:4,give:[p(5)],get:[p(6)],private_gain:19,partner_public_gain:3}]}
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(TradeSearch,{data:allMatched,now})),/Custom trade/,'the merged offer row already opens the workbench')
  assert.match(renderToStaticMarkup(React.createElement(TradeSearch,{data:{send_out_trades:[],incoming_offers:[]},now})),/<summary>Custom trade<\/summary>/)
 })
})

test('recent drops keep provenance only; a plan or check attaches only to the exact same swap',async()=>{
 const now=Date.parse('2026-11-04T12:00:00Z'),turner={id:1,name:'Myles Turner',injury:'ACTIVE'},wagler={id:3,name:'Keaton Wagler'}
 const blunders={window_days:7,worst:{id:3,name:'Keaton Wagler'},rows:[{player:turner,dropped_by:'Team 1',dropped_at:now-4*86400000,availability:{state:'free_agent'},health:{status:'ACTIVE'},claim_plan:'Plan: add Myles Turner · drop Keaton Wagler',assessment:{chance_delta_pp:6.5,points_delta:32.5,drop:'Keaton Wagler'}}]}
 await rendered('Blunders',({RecentDrops})=>{
  const html=renderToStaticMarkup(React.createElement(RecentDrops,{data:{as_of:new Date(now).toISOString(),blunders},now}))
  assert.match(html,/dropped by Team 1 4d ago/)
  assert.doesNotMatch(html,/Wagler|32\.5|6\.5|Claim plan/)
 })
 await rendered('Moves',({StreamMoves})=>{
  const date='2026-11-04',candidate=(adds,drops,pp)=>({kind:adds.length>1?'pair':'single',adds,drops,matchup_gain:40,after_matchup_gain:1,acquisitions:adds.length,assessment:{chance_delta_pp:pp},depth_change:0,depth_value:0})
  const pair=candidate([turner,{id:2,name:'Other',injury:'ACTIVE'}],[wagler,{id:4,name:'B'}],8.2),single=candidate([turner],[wagler],6.5)
  const run={date,recorded_at:'2026-11-04T15:42:00Z',status:'shadow_swap',step:twoStarts({add:{id:1,name:'Myles Turner'},drop:{id:3,name:'Keaton Wagler'}}),reason:'would swap'}
  const data=candidates=>({basis_values:corrected(1,2),as_of:new Date(now).toISOString(),date,rules:{remaining_matchup:3},blunders,pickup_assessment:{version:'schedule-swap-v2',baseline:{},remaining_acquisitions:3,candidates:candidates.map(withPath)}})
  const pairHtml=renderToStaticMarkup(React.createElement(StreamMoves,{data:data([pair]),now,runs:[run]}))
  assert.match(pairHtml,/Myles Turner dropped by Team 1 4d ago/)
  assert.doesNotMatch(pairHtml,/Claim plan|check vs|courtside swap|Autopilot/,'a pair row that shares an add carries no singleton plan, check or step')
  const singleHtml=renderToStaticMarkup(React.createElement(StreamMoves,{data:data([single]),now,runs:[run]}))
  assert.match(singleHtml,/one-for-one check vs Keaton Wagler: \+6\.5 pp, \+32\.5 pts/)
  assert.match(singleHtml,/Claim plan.*Plan: add Myles Turner · drop Keaton Wagler/)
  assert.match(singleHtml,/Shadow run .*, nothing submitted: would add Myles Turner, drop Keaton Wagler\./)
  assert.match(singleHtml,/<\/details><div class="cs-step-act"><span class="cs-chip cs-tone--home">Not done<\/span>.*title="courtside swap --add &#x27;Myles Turner&#x27; --drop &#x27;Keaton Wagler&#x27;">Copy command</,'the exact step carries its status and preview command')
  const linked=renderToStaticMarkup(React.createElement(StreamMoves,{data:{...data([single]),our_team:3,espn:{league_id:9,season:2027,team_id:3}},now,runs:[run]}))
  assert.match(linked,/<a class="cs-step-espn" href="https:\/\/fantasy\.espn\.com\/basketball\/rosterfix\?leagueId=9&amp;seasonId=2027&amp;teamId=3&amp;players=1&amp;type=add&amp;outgoingPlayers=3"/)
  const melton={id:5,name:'De\'Anthony Melton'},planFor=(row,worst)=>({...data([candidate([turner],[wagler],6.5)]),blunders:{...blunders,worst,rows:[{...blunders.rows[0],...row}]}})
  const unassessed=renderToStaticMarkup(React.createElement(StreamMoves,{data:planFor({assessment:{blocked_reason:'Outside the five-row paired assessment budget'}},{id:3,name:'Keaton Wagler'}),now}))
  assert.match(unassessed,/Claim plan.*Plan: add Myles Turner · drop Keaton Wagler/,'an unassessed plan drops the weakest slot and still reaches its row')
  const otherWorst=renderToStaticMarkup(React.createElement(StreamMoves,{data:planFor({},melton),now}))
  assert.match(otherWorst,/Claim plan.*Plan: add Myles Turner · drop Keaton Wagler/,'the assessed drop wins over a different weakest slot')
  const legacy={as_of:new Date(now).toISOString(),rules:{remaining_matchup:3},market:{candidates:[{gain:5,add:{id:8,name:'Legacy',injury:'ACTIVE',schedule_context:{matchup_remaining:{games:3}}},drop:{id:9,name:'D'},assessment:{}}]}}
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(StreamMoves,{data:legacy,now})),/Legacy/)
 })
})

test('autopilot run log is descriptive, an unmatched step in Risks carries its action, and adds show once',async()=>{
 const step=twoStarts({add:{id:1,name:'Oso Ighodaro'},drop:{id:3,name:'Keaton Wagler'}}),radar={basis_values:corrected(1)},as_of='2026-11-04T16:00:00Z'
 const autopilot={as_of,mode:'shadow',runs:[{date:'2026-11-04',recorded_at:'2026-11-04T15:42:00Z',status:'shadow_swap',step,current_code:true,reason:'would swap'}],budget:{remaining:6,cap:7}}
 await rendered('Autopilot',({AutopilotReview,AutopilotStats})=>{
  const html=renderToStaticMarkup(React.createElement(AutopilotReview,{data:autopilot}))
  assert.match(html,/Oso Ighodaro for Keaton Wagler/);assert.doesNotMatch(html,/courtside swap|--apply/)
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(AutopilotStats,{data:autopilot})),/Adds/)
 })
 await rendered('Risks',({default:Risks})=>{
  const today={fetched_at:as_of,recommendations:[],conflicts:[],players:[{id:5,name:'Hurt',slot:'IR',starter:false,game:null,injury:'OUT',target:'IR'},{id:6,name:'Stashed',slot:'IR',starter:false,game:{state:'pre',opponent:'MIN'},injury:'ACTIVE',target:'IR'}]}
  const html=renderToStaticMarkup(React.createElement(Risks,{today,radar,radarError:'Refresh failed',eye:{players:{}},autopilot:{data:autopilot}}))
  assert.match(html,/\d [AP]M \(\d+:\d\d [AP]M PT\) · would swap<\/small><span class="cs-mv-what"><span title="Oso Ighodaro for Keaton Wagler">Ighodaro for Wagler</);assert.doesNotMatch(html,/why this step/,"the run reason is not repeated as prose");assert.match(html,/Not done<\/span><button type="button" title="courtside swap --add &#x27;Oso Ighodaro&#x27; --drop &#x27;Keaton Wagler&#x27;">Copy command/);assert.doesNotMatch(html,/--apply/)
  assert.match(html,/Healthy in IR with a game today/);assert.match(html,/>Out</)
  assert.match(renderToStaticMarkup(React.createElement(Risks,{today,autopilot:{data:{...autopilot,fa_bias:[{status:'thin',n:4}]}}})),/<small>FA overrated<\/small><strong>\?<\/strong><small>too little history<\/small>/)
  const gained={...autopilot,runs:autopilot.runs.map(r=>({...r,gain:{step:12.5,pool_x08_step:6.4,credited_starts:1}}))},why=renderToStaticMarkup(React.createElement(Risks,{today,radar,autopilot:{data:gained}}))
  assert.match(why,/\+12\.5/);assert.match(why,/\+6\.4 if FAs overrated/);assert.match(why,/title="would swap">Shadow run, nothing submitted\. \+1 start that counts\. Keaton Wagler isn&#x27;t on the keep list\.</,'the plain why opens with the review')
  assert.match(html,/Radar stale · no injury type or exits/)
 })
})

test('Attention lists only open watchdog alerts and hides when all are resolved',async()=>{
 await rendered('WatchdogAlerts',({AlertsCard})=>{
  const resolved={name:'auto-lineup',message:'Run failed',fix:'courtside lineup',resolved_at:'2026-11-04T22:31:00Z'}
  assert.equal(renderToStaticMarkup(React.createElement(AlertsCard,{alerts:[resolved]})),'')
  assert.equal(renderToStaticMarkup(React.createElement(AlertsCard,{alerts:[]})),'')
  const html=renderToStaticMarkup(React.createElement(AlertsCard,{alerts:[resolved,{name:'trades',message:'Trade job failed',fix:'courtside trades'}]}))
  assert.match(html,/role="alert"/);assert.match(html,/<b title="trades">Trades<\/b>/);assert.match(html,/courtside trades/)
  assert.doesNotMatch(html,/auto-lineup|resolved/)
  const acked={name:'healthy-in-ir',message:'Healthy player(s) in IR',fix:'courtside lineup',acknowledged_at:'2026-11-09T00:41:43Z'}
  assert.equal(renderToStaticMarkup(React.createElement(AlertsCard,{alerts:[acked]})),'')   // Acknowledged: off the banner.
 })
})

test('every pager page lists the same number of Updated feeds, so one provider keeps its hook count',async()=>{
 let pages
 await rendered('Pager',({PAGES})=>{pages=PAGES})
 await rendered('Updated',({PAGE_FEEDS})=>{
  assert.ok(pages.length>=3)
  assert.equal(new Set(pages.map(v=>PAGE_FEEDS[v]?.length)).size,1)
  assert.ok(pages.every(v=>PAGE_FEEDS[v]))
 })
})

test('League standings take new records from Radar and retain completed weekly scoring',async()=>{
 await rendered('LeagueStandings',({default:LeagueStandings})=>{
  const team=(record,pf)=>({id:1,name:'Our team',record,pf,pa:100,win_pct:1})
  const saved={as_of:'2026-11-23T20:00:00Z',teams:[team([1,0,0],201)],our_team_id:1,playoffs:4,
               weeks:[{week:1,pf:201,pa:100,average:150,all_play:[1,0,0]}]}
  const live={as_of:'2026-11-24T04:15:00Z',teams:[team([2,0,0],345)],our_team_id:1,playoffs:4}
  const render=(data,liveStandings)=>renderToStaticMarkup(React.createElement(LeagueStandings,{data,liveStandings}))
  const html=render({standings:saved},live)
  assert.match(html,/dateTime="2026-11-24T04:15:00.000Z">Standings updated/)
  assert.match(html,/>345</)
  assert.match(html,/>201 \/ 100</)
  assert.match(render(undefined,live),/>345</)
  assert.match(render({standings:saved},{...live,as_of:'2026-11-23T19:00:00Z'}),/>201</)
 })
})

test('refresh progress shows the real stages for the open view',async()=>{
 await rendered('UpdateProgress',({UpdateProgressView})=>{
  const data={'/api/field':{stage:'capturing'},'/api/simulation':{stage:'queued'},
              '/api/season':{stage:'idle'},'/api/plan':{stage:'building'}}
  const render=view=>renderToStaticMarkup(React.createElement(UpdateProgressView,{view,data}))
  assert.match(render('League'),/role="status"/)
  assert.match(render('League'),/Standings and activity · collecting data/)
  assert.match(render('League'),/Matchup odds · waiting to rebuild/)
  assert.doesNotMatch(render('League'),/Playoff forecast|Weekly plan/)
  assert.match(render('Plan'),/Weekly plan · rebuilding/)
  assert.equal(render('About'),'')
 })
})

test('header shows the oldest odds or roster capture in the viewer clock and names only overdue feeds',async()=>{
 const {clockText,overdue}=await import('../frontend/ui/state.js')
 const now=Date.parse('2026-11-04T23:30:00Z')
 assert.equal(clockText(Date.parse('2026-11-04T23:19:23Z'),now),'6:19 PM')
 assert.equal(clockText(Date.parse('2026-11-02T23:19:23Z'),now),'Nov 2, 6:19 PM')
 assert.equal(clockText(Date.parse('2026-11-04T06:00:00Z'),now),'1:00 AM','the local day, not the Pacific one, decides the date')
 const at=new Date(now-20*60000).toISOString()
 assert.equal(overdue({as_of:at,fresh_until:new Date(now+60000).toISOString()},null,{now}),false,'fresh_until outranks a short maxAge')
 assert.equal(overdue({as_of:at,fresh_until:new Date(now-60000).toISOString()},null,{now}),true)
 assert.equal(overdue({as_of:new Date(now).toISOString()},'ESPN timeout',{now}),true)
 await rendered('Updated',({updatedStatus,UpdatedView,LateView})=>{
  const feeds=[{name:'Odds',maxAge:900000,data:{captured_at:'2026-11-04T23:19:23Z',fresh_until:'2026-11-04T23:34:23Z'}},{name:'Roster',maxAge:900000,data:{as_of:'2026-11-04T23:19:06Z',fresh_until:'2026-11-04T23:34:06Z'}},{name:'Lineup',maxAge:300000,data:{fetched_at:'2026-11-04T23:29:00Z',stale:false}}]
  const quiet=updatedStatus(feeds,now);assert.equal(quiet.time,Date.parse('2026-11-04T23:19:06Z'));assert.deepEqual(quiet.late,[])
  assert.equal(updatedStatus([{...feeds[0],data:{captured_at:'2026-11-04T23:30:00Z'}},feeds[1]],now).time,Date.parse('2026-11-04T23:19:06Z'))
  assert.equal(updatedStatus([feeds[0],{name:'Roster',data:null}],now).time,null)
  const html=renderToStaticMarkup(React.createElement(UpdatedView,quiet))
  assert.equal(html.split(/<[^>]*>/).join(''),'Updated 6:19 PM');assert.equal(renderToStaticMarkup(React.createElement(LateView,quiet)),'')
  const late=updatedStatus(feeds,Date.parse('2026-11-04T23:35:00Z'));assert.deepEqual(late.late,['Odds','Roster','Lineup'])
  assert.equal(renderToStaticMarkup(React.createElement(LateView,late)),'','late is not a banner')
  assert.match(renderToStaticMarkup(React.createElement(UpdatedView,late)),/Updated 6:19 PM · 15m old</)
  assert.deepEqual(updatedStatus(feeds.map(f=>({...f,refreshing:true})),Date.parse('2026-11-04T23:35:00Z')).late,[],'a feed being refreshed is loading, not late')
  assert.deepEqual(updatedStatus([{name:'Odds',data:null,error:null}],now),{time:null,late:[],failed:[],now},'loading names nothing')
  const failed=updatedStatus([feeds[0],{...feeds[1],error:'Refresh failed; showing the last saved result.'}],now)
  assert.deepEqual([failed.late,failed.failed],[[],['Roster']])
  assert.match(renderToStaticMarkup(React.createElement(LateView,failed)),/role="status"><span class="cs-late-failed">Couldn&#x27;t refresh Roster<\/span><\/p>/)
  assert.match(renderToStaticMarkup(React.createElement(LateView,{late:['Odds'],failed:['Roster']})),/>Couldn&#x27;t refresh Roster<\/span><\/p>/)
 })
 await rendered('Home',({default:Home})=>{assert.doesNotMatch(renderToStaticMarkup(React.createElement(Home)),/ ago|stale|cs-freshness/)})
})

test('trade pass rules are behind the trade details or the shared sheet',async()=>{
 await rendered('Trades',({TradeMoves})=>{
  const p=id=>({id,name:`P${id}`}),now=Date.parse('2026-11-04T12:00:00Z')
  const priv={partner_team_id:2,give:[p(1)],get:[p(9)],our_private_gain:80,partner_public_gain:3,partner_perceived_gain:2}
  const espn={partner_team_id:3,give:[p(2)],get:[p(8)],our_gain:40,partner_gain:3}
  const one=renderToStaticMarkup(React.createElement(TradeMoves,{data:{send_out_trades:[priv],incoming_offers:[]},now}))
  assert.doesNotMatch(one,/Rows without a chip pass/)
  assert.match(one,/<\/summary>.*Pass · App rule · Ours &gt;1/)
  const same=renderToStaticMarkup(React.createElement(TradeMoves,{data:{send_out_trades:[priv,{...priv,partner_team_id:4}],incoming_offers:[]},now}))
  assert.match(same,/<dialog.*Rows without a chip pass the app rule: Ours &gt;1/)
  const mixed=renderToStaticMarkup(React.createElement(TradeMoves,{data:{send_out_trades:[priv,espn],incoming_offers:[]},now}))
  assert.doesNotMatch(mixed,/Rows without a chip pass/,'two rules: each row keeps its own')
 })
})

test('points-only trade scenarios explain their scope; unsupported missing odds stay blocked',async()=>{
 await rendered('Trades',({TradeDetail})=>{
  const trade={give:[],get:[],our_gain:5,partner_gain:5},html=t=>renderToStaticMarkup(React.createElement(TradeDetail,{trade:t,notes:{}}))
  assert.ok(html(trade).includes('Playoff odds not checked'))
  const scoped=html({...trade,odds_scope:'points_only',odds_reason:'Playoff odds are not estimated for this short-horizon points scenario.'})
  assert.ok(scoped.includes('Playoff odds are not estimated'));assert.ok(!scoped.includes('Playoff odds not checked'))
 })
})

test('Ways hides a hold-only result and labels a zero odds change in percentage points',async()=>{
 await rendered('MoveStory',({Ways})=>{
  const props={radar:{date:'2026-11-22',as_of:'2026-11-22T12:00:00Z',
   add_plan:{plan:{steps:[]},budget:{remaining:1,cap:6}}}}
  const render=()=>renderToStaticMarkup(React.createElement(Ways,props))
  assert.equal(render(),'')
  props.radar.pickup_assessment={candidates:[withPath({
   adds:[{id:1,name:'Wire Player'}],drops:[{id:2,name:'Stream Spot'}],
   matchup_gain:4,assessment:{chance_delta_pp:0},
  })]}
  assert.match(render(),/Win chance \+0\.0 pp/)
 })
})
