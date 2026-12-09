import test from 'node:test'
import assert from 'node:assert/strict'
import {limboView} from '../frontend/limbo-view.js'
const curve=(n,eff,p14,band14,verdict)=>({n,effective_n:eff,from_today:{7:0,14:p14,30:0.4,60:0.55},by_deadline:0.56,by_season_end:0.7,
 band:{7:[0,0],14:band14,30:[0.15,0.65],60:[0.3,0.8],deadline:[0.3,0.83]},
 bench:{verdict,range:['2026-11-14','2026-12-14'],conservative:'2026-11-14',conservative_kind:'pivot now'}})
const row={id:7,name:'Dejounte Murray',version:'limbo-v1.1',category:'sitting',onset:'2026-11-13',days_in_limbo:1,slot:'ir',verdict:'hold',
 curves:{similar:curve(27,16.3,0.14,[0,0.34],'pivot now'),pooled:curve(16,16,0.12,[0,0.31],'pivot now')},
 alternative:{injured_at_request:'real',bench:{verdict:'pivot now'}},disagree:false,
 verdict_text:'Hold while in IR: the spot costs nothing.',
 cases:[{display:'Eric Bledsoe',season:2018,mode:'sitting',days:18,team_games_missed:9,moved:'traded',weight:0.75,initiator:'player'},
  {display:'Ben Simmons',season:2022,mode:'sitting',days:null,team_games_missed:82,moved:'traded',weight:0.45,initiator:'player'}]}
test('limbo shows both curves per checkpoint with bands, effective n and weighted cases',()=>{
 const v=limboView(row)
 assert.equal(v.verdict,'hold while in IR');assert.equal(v.tone,'muted')
 assert.deepEqual(v.rows.map(r=>r.name),['14d','30d','60d','NBA deadline'])
 assert.deepEqual(v.rows[0].bars.map(b=>[b.curve,b.pct,b.range]),[['similar','14%','0%–34%'],['pooled','12%','0%–31%']])
 assert.equal(v.n,'similar cases n 27 (effective 16.3) · pooled v1 n 16 (effective 16)')
 assert.equal(v.alternative,'If the injury is real: pivot now')
 assert.deepEqual(v.cases.map(c=>[c.weight,c.outcome]),[['0.75','back in 18d (9 games)'],['0.45','not back that season (82 games)']])
 assert.equal(v.text,'Hold while in IR: the spot costs nothing.')
})
test('on the bench the bench verdict leads; a pooled-only row still renders',()=>{
 const v=limboView({...row,slot:'bench',verdict:'pivot now'})
 assert.equal(v.verdict,'pivot now');assert.equal(v.tone,'danger')
 const away=limboView({...row,category:'away',curves:{pooled:{...curve(447,447,0.7,null,'hold'),band:null}},alternative:null})
 assert.deepEqual(away.rows[0].bars.map(b=>b.range),['no band'])
 assert.equal(limboView(null),null)
})
test('the kernel check is one line and the comparison shades each penalty',()=>{
 const v=limboView({...row,sensitivity:{line:'IR hold in all 729 weightings; bench pivot now in 728'},
  comparison:{live:{initiator:'player',age:30,salary:'mid',motivation:'rebuilding',injury:'listed'},
   rows:[{case:'Eric Bledsoe 2017-18',weight:0.75,days:18,outcome:'back in 18d (9 games)',moved:'traded',
    cells:{initiator:{text:'✓',status:'match',factor:1},era:{text:'2017-18 ×0.75',status:'mismatch',factor:0.75}}}],
   excluded:[{case:'Enes Kanter 2018-19',why:'initiator unconfirmed'}]}})
 assert.equal(v.sensitivity,'Kernel check: IR hold in all 729 weightings; bench pivot now in 728')
 assert.deepEqual(v.comparison.heads,['initiator','age','salary','team','injury','era'])
 const [r]=v.comparison.rows
 assert.deepEqual(r.cells.map(c=>[c.key,c.text,c.cut]),[['initiator','✓',0],['age','?',0],['salary','?',0],['motivation','?',0],['injury','?',0],['era','2017-18 ×0.75',0.25]])
 assert.equal(r.weight,'0.75');assert.equal(v.comparison.excluded[0].text,'Enes Kanter 2018-19: initiator unconfirmed')
 assert.equal(limboView(row).comparison,null)
})
test('LLM rubric weights add a third curve and a weight column with scores on tap',()=>{
 const llmCurve={...curve(27,14.2,0.13,[0,0.35],'pivot now'),unstable:false,agreement:{spearman:0.979},named_vs_anon:{spearman:0.987}}
 const v=limboView({...row,curves:{...row.curves,llm:llmCurve},
  comparison:{live:{},rows:[{case:'Jimmy Butler 2024-25',weight:0.45,days:16,outcome:'back in 16d',cells:{},
   llm_weight:0.61,llm_scores:{initiator:10,leverage:5,team_incentive:5,role:5,injury:8,age_stage:6,era:10},llm_rationale:'formal request, same CBA'}],excluded:[]}})
 assert.deepEqual(v.curves.map(c=>c.key),['similar','pooled','llm'])
 assert.equal(v.rows[0].bars.length,3)
 assert.equal(v.llm.agreement,'runs ρ 0.979, named vs anonymized ρ 0.987')
 const [r]=v.comparison.rows
 assert.equal(v.comparison.llm,true);assert.equal(r.llmWeight,'0.61')
 assert.equal(r.rubric.scores.map(s=>s.score).join(','),'10,5,5,5,8,6,10');assert.equal(r.rubric.rationale,'formal request, same CBA')
})
