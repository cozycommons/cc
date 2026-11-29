import test from 'node:test'
import assert from 'node:assert/strict'
import {playerTags,tagEvidence,pairRow,TAG_MIN} from '../frontend/tag-view.js'
import {poolView} from '../frontend/moves-view.js'

const bench={score:.9,evidence:{team_games:8,blowouts:4,his_blowouts:3,benched:2,q4_close:9,minutes:{close:34,blowout:26},
 games:[{date:'2026-10-21',margin:24,q4:1,benched:true},{date:'2026-10-25',margin:-22,q4:8,benched:false},{date:'2026-10-29',margin:30,q4:0,benched:true}]}}

test('bench risk shows team blowouts and the 4th quarters he sat as dots',()=>{
 const e=tagEvidence('bench_risk',bench)
 assert.deepEqual(e.team,[true,true,true,true,false,false,false,false])
 assert.deepEqual(e.sat.map(g=>g.benched),[true,false,true]);assert.equal(e.rows[0].text,'26 · 34')
})
test('one tag per player, strongest first, nothing under the floor; retired buy and sell tags never show',()=>{
 const eye={players:{7:{tags:{bench_risk:bench,buy_low:{score:.9},sell_high:{score:.9}}},8:{tags:{bench_risk:{...bench,score:TAG_MIN-.01}}}},tags:{versions:{bench_risk:'bench-risk-v1'}}}
 assert.deepEqual(playerTags(eye,{id:7}).map(t=>t.key),['bench_risk'])
 assert.deepEqual(playerTags(eye,{id:8}),[]);assert.deepEqual(playerTags(null,{id:7}),[])
})
test('Who\'s out there carries the tag with its evidence and one mark per row',()=>{
 const radar={date:'2026-11-06',model:{shrink:{factor:1},availability:{ACTIVE:1}},available:[{id:1,name:'Benched Starter',projection:20,status:'FREEAGENT',injury:'ACTIVE'}],
  roster_review:[],basis_values:{source:'autopilot',values:{1:20}},add_plan:{pool:{candidates:[1]}}}
 const row=poolView(radar,{eye:{players:{1:{tags:{bench_risk:bench}}}}}).rows[0]
 assert.equal(row.mark.key,'bench_risk');assert.equal(row.mark.text,'Bench risk');assert.ok(row.tags[0].evidence.team.length)
 const fragile=poolView(radar,{eye:{players:{1:{tags:{bench_risk:bench},fraud_watch:{fragility:.5,flags:['tiny_sample']}}}}}).rows[0]
 assert.equal(fragile.mark.key,'fragile')  // Fragile outranks Bench risk for the one inline mark.
})
test('teammate opportunity draws predicted volume against frozen baseline with sample coverage',()=>{
 const x={score:.4,evidence:{baseline_fpts:20,bump:4,baseline_minutes:20,minutes_bump:3,baseline_fga:8,shots_bump:2,star:'Star',return_date:'2026-12-12',source:'same star',with_games:20,without_games:8}}
 const tag=playerTags({players:{2:{tags:{teammate_out:x}}},tags:{versions:{teammate_out:'teammate-out-v1'}}},{id:2})[0]
 assert.equal(tag.text,'Teammate out +4/g');assert.match(tag.title,/unproven/)
 assert.deepEqual(tag.evidence.rows.map(r=>r.text),['24 · 20','23 · 20','10 · 8'])
 assert.match(tag.evidence.context,/Star.*20\/8/)
})

test('news-watch-v1: one tag with deduplicated outlets as links; healthy shows nothing; an alert reaches Risks', async () => {
 const {newsTag}=await import('../frontend/tag-view.js'),{riskRows}=await import('../frontend/risk-view.js')
 const news={status_class:'away_from_team',label:'away from team',conflicts_espn:true,confidence:.85,expected_return:null,return_basis:'none',summary:'Asked for a trade.',
  sources:[{url:'https://www.rotowire.com/a',outlet:'RotoWire',published:'2026-11-13'},{url:'https://www.rotowire.com/b',outlet:'RotoWire',published:null},{url:'https://www.espn.com/c',outlet:'ESPN',published:'2026-11-13'}]}
 const tag=newsTag(news)
 assert.equal(tag.text,'news: away from team')
 assert.deepEqual(tag.links.map(l=>l.name),['RotoWire','ESPN'])
 assert.equal(tag.tone,'danger')
 assert.match(tag.title,/unproven/)
 assert.equal(newsTag({...news,status_class:'healthy'}),null)
 // ESPN lists him ACTIVE; the news alone puts him in Risks, ranked first for the conflict.
 const [row]=riskRows([{id:4,name:'Dejounte Murray',health:'ACTIVE',slot:0}],{},{4:{news}})
 assert.equal(row.news.text,'news: away from team')
 assert.equal(row.rank,0)
})

test('absence-v1 tag: a non-injury reason puts a healthy-listed player in Risks; no severity line after a failed study',async()=>{
 const {absenceTag}=await import('../frontend/tag-view.js'),{riskRows}=await import('../frontend/risk-view.js')
 const absence={official:{status:'Out',reason:'Personal Reasons',stale:true},espn:{status:'Out',return_date:'2026-11-20'},
  diagnosis:{label:'ankle'},non_injury:{category:'personal',source:'official'},flags:['non_injury','unlisted'],
  team_context:{tier:'lottery',p:.47},severity:null}
 const tag=absenceTag(absence)
 assert.equal(tag.text,'absence: personal reasons')
 assert.equal(tag.tone,'danger')
 assert.equal(tag.severity,null)
 assert.match(tag.title,/unproven.*no longer listed.*off official report/)
 assert.equal(absenceTag({...absence,non_injury:null,flags:['lottery_team']}),null,'context alone is not a tag')
 const rows=riskRows([{id:1,name:'Murray',health:'ACTIVE',slot:0}],{},{1:{absence}})
 assert.equal(rows.length,1)
 assert.equal(rows[0].absence.key,'absence')
 const shown=absenceTag({...absence,severity:{q25:3,q75:8,p14:.7,median:5}})
 assert.equal(shown.severity,'ankle: typical 3–8 games, 70% back in 14d')
})

test('limbo-events-v1 tag: IR eligibility leads a team change, ranks first in Risks; unknown kinds are ignored',async()=>{
 const {limboTag}=await import('../frontend/tag-view.js'),{riskRows}=await import('../frontend/risk-view.js')
 const limbo=[{kind:'team_change',from_abbrev:'NOP',to_abbrev:'PHX',observed_at:'2026-11-14T20:00:00+00:00'},
  {kind:'ir_ineligible',status:'ACTIVE',observed_at:'2026-11-14T21:00:00+00:00'}]
 const tag=limboTag(limbo)
 assert.equal(tag.text,'IR: not eligible')
 assert.match(tag.title,/display only.*traded: NOP → PHX/)
 assert.equal(limboTag([limbo[0]]).text,'traded: NOP → PHX')
 assert.equal(limboTag([{kind:'override_expiry',until:'2026-11-27'}]).text,'override ends 11/27')
 assert.equal(limboTag([{kind:'something_new'}]),null)
 const rows=riskRows([{id:1,name:'Murray',health:'ACTIVE',slot:0}],{},{1:{limbo}})
 assert.equal(rows[0].rank,0)
 assert.equal(rows[0].limbo.key,'limbo')
})
