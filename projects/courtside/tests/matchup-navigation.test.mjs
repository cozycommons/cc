import test from 'node:test'
import assert from 'node:assert/strict'
import {pacificDate,routeFromHash,matchupHref,gamesLeft,forecastRead,linePoints,stepCapture,nearestCapture,leagueMatchupData} from '../frontend/matchup-navigation.js'
const teams=[{id:3,name:'Jordan'},{id:6,name:'Opponent'}]
test('week-specific routes survive a direct open and reject ambiguous keys',()=>{
 assert.deepEqual(routeFromHash(matchupHref(2,'3-6')),{view:'Matchup',week:2,key:'3-6'})
 assert.equal(routeFromHash('#/matchup/nope').view,'Home')
 assert.equal(routeFromHash('#/league').view,'League')
})
test('forecast one-liner respects unknown games and final results',()=>{
 const days=[{state:'projected',games:[22,22]}]
 assert.equal(forecastRead({teams,scores:[100,90],totals:[400,370],chance:60,days}),'Projected: Jordan by 30 · 22 games left each')
 assert.deepEqual(gamesLeft([{state:'projected',games:[null,2]},{state:'projected',games:[3,2]}]),[null,4])
 assert.match(forecastRead({teams,scores:[100,90],totals:[400,370],days:[]}),/Games unverified/)
 assert.equal(forecastRead({teams,scores:[100,90],days:[{state:'final'}]}),'Final · Jordan wins')
})
test('pointer and keyboard inspect real saved captures; both lines hold flat through gaps',()=>{
 const trend=[{time:10,chance:70},{time:20,chance:40},{time:100,chance:60}]
 assert.equal(nearestCapture(trend,90),2)
 assert.equal(stepCapture(1,'Home',3),0);assert.equal(stepCapture(1,'End',3),2)
 assert.equal(stepCapture(2,'ArrowRight',3),2);assert.equal(stepCapture(0,'ArrowLeft',3),0)
 const a=linePoints(trend).split(' ').map(p=>p.split(',').map(Number)),b=linePoints(trend,1).split(' ').map(p=>p.split(',').map(Number))
 assert.equal(a.length,3)
 a.forEach((p,i)=>{assert.equal(p[0],b[i][0]);assert.equal(p[1]+b[i][1],100)})
 assert.equal(a[0][1],30)
})
test('other-pair detail uses canonical public captures and keeps departed players',()=>{
 const data={matchup_id:2,date:'2026-10-29',teams:['Owner','Owner opponent'],swings:[{primary:'news',chance_delta_pp:20}],captures:[{chance:99}],league_captures:{'3-6':[{chance:55,captured_at:'2026-10-29T04:00:00Z'}]},league:[{home:teams[0],away:teams[1],scores:[100,90],projected_totals:[400,370],chance:55,history:[{date:'2026-10-28',actual:[36,29],games:[1,1],expected:[30,20],expectation_basis:'frozen_counting_starters',players:[[{id:99,name:'Daniel Gafford',points:36,expected:30,pregame:true}],[]]}],days:[{date:'2026-10-29',state:'projected',expected:[30,20],games:[1,1]}]}]}
 const detail=leagueMatchupData(data,2,'3-6')
 assert.deepEqual(detail.swings,[])
 assert.equal(detail.version,'scenario-v1');assert.equal(detail.captures[0].chance,55);assert.equal(detail.captures[0].scoring_date,'2026-10-28');assert.equal(detail.captures[0].version,'scenario-v1')
 assert.deepEqual(detail.performance[0].baseline,[30,20]);assert.deepEqual(detail.performance[0].average,[null,null]);assert.equal(detail.performance[0].players[0][0].actual,36)
 assert.equal(detail.performance[0].players[0][0].pregame_expected,30)
 assert.equal(detail.days.at(-1).ours,400)
 assert.equal(leagueMatchupData(data,1,'3-6'),null)
})

test('Pacific day boundaries do not merge UTC-midnight captures',()=>{assert.equal(pacificDate('2026-10-29T04:00:00Z'),'2026-10-28');assert.equal(pacificDate('2026-10-29T17:00:00Z'),'2026-10-29')})

test('displayed win scenarios complement after rounding and bound live extremes',async()=>{
 const {winPercentages}=await import('../frontend/analytics-format.js')
 assert.deepEqual(winPercentages(79.5),['80%','20%'])
 assert.deepEqual(winPercentages(85.5),['86%','14%'])
 assert.deepEqual(winPercentages(100),['>99%','<1%'])
 assert.deepEqual(winPercentages(100,true),['100%','0%'])
})
test('league history keeps the projection for the selected model basis',()=>{
 const entry={home:teams[0],away:teams[1],scores:[10,20],history:[{date:'2026-10-28',actual:[10,20],projection:[30,40],projection_v2:[31,41]}],days:[],v2:{days:[],chance:50}}
 const data={matchup_id:2,date:'2026-10-29',league:[entry]}
 assert.deepEqual(leagueMatchupData(data,2,'3-6').performance[0].projection,[31,41])
 delete entry.v2
 assert.deepEqual(leagueMatchupData(data,2,'3-6').performance[0].projection,[30,40])
})
