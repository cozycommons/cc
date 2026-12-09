import {pair} from './analytics-format.js'
export function routeFromHash(hash) {
  const match=hash.match(/^#\/matchup\/(\d+)\/(\d+)-(\d+)$/)
  if(match)return {view:'Matchup',week:Number(match[1]),key:`${match[2]}-${match[3]}`}
  // Roster and Trades merged into Home's story; their old links land there.
  const names={home:'Home',plan:'Plan',league:'League',pundits:'Pundits',settings:'Settings',about:'About',kit:'Kit',today:'Home',roster:'Home',trades:'Home',radar:'Home',lab:'About'}
  return {view:names[hash.replace(/^#\//,'')]||'Home'}
}
export function pacificDate(value) {
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(value))
  const values=Object.fromEntries(parts.map(p=>[p.type,p.value]));return `${values.year}-${values.month}-${values.day}`
}
const savedRows=(rows,version)=>(rows||[]).filter(c=>Number.isFinite(Date.parse(c.captured_at))&&Number.isFinite(c.chance)).map(c=>({...c,scoring_date:c.scoring_date||pacificDate(c.captured_at),version})).sort((a,b)=>Date.parse(a.captured_at)-Date.parse(b.captured_at))
// Our own captures are in our order; league rows are home first.
function v2Captures(data,key,entry) {
  if(!entry.ours)return data.league_v2_captures?.[key]
  const flip=data.team_ids?.[0]!==entry.home.id
  return (data.captures||[]).filter(c=>c.version==='scenario-v2').map(c=>flip?{...c,chance:100-c.chance,low:null,high:null,projected_totals:[...c.projected_totals].reverse(),scores:[...c.scores].reverse()}:c)
}
// v1 history until v2 starts. Extend unchanged scenarios only through the latest saved report, never wall-clock now.
export function leagueCaptures(data,key,entry) {
  const model=entry.v2||entry,version=entry.v2?'scenario-v2':'scenario-v1'
  const v2=entry.v2?savedRows(v2Captures(data,key,entry),'scenario-v2'):[],start=v2.length?Date.parse(v2[0].captured_at):Infinity
  const rows=[...savedRows(data.league_captures?.[key],'scenario-v1').filter(c=>Date.parse(c.captured_at)<start),...v2]
  const time=Date.parse(data.captured_at)
  if(rows.length&&Number.isFinite(time)&&time>Date.parse(rows.at(-1).captured_at)&&Number.isFinite(model.chance))rows.push({captured_at:data.captured_at,scoring_date:pacificDate(data.captured_at),version,chance:model.chance,low:model.low,high:model.high,projected_totals:model.projected_totals,reportEndpoint:true})
  return rows
}
export const matchupHref=(week,key)=>`#/matchup/${week}/${key}`
export function gamesLeft(days=[]) {
  if(!days.length)return [null,null]
  return days.filter(d=>d.state==='projected'||d.state==='live'&&!pair(d.actual)).reduce((sum,d)=>sum.map((v,i)=>v!==null&&Number.isFinite(d.games?.[i])?v+d.games[i]:null),[0,0])
}
// you: Home's own matchup, where side 0 reads "You" instead of the team's full name.
export function forecastRead({teams,scores,totals,chance,days=[],you=false}) {
  if(days.length&&days.every(d=>d.state==='final')&&pair(scores))return scores[0]===scores[1]?`Final · tied ${Math.round(scores[0])}–${Math.round(scores[1])}`:`Final · ${teams[scores[0]>scores[1]?0:1].name} wins`
  const margin=pair(totals)?Math.round(totals[0]-totals[1]):null
  const finish=margin===null?'Projection unavailable':margin===0?'Projected to finish even':`Projected: ${you&&margin>0?'You':teams[margin>0?0:1].name} by ${Math.abs(margin)}`
  const left=gamesLeft(days)
  const games=!pair(left)?'Games unverified':left.every(v=>v===0)?'Last games live':left[0]===left[1]?`${left[0]} games left each`:`${left[0]} vs ${left[1]} games left`
  return `${finish} · ${games}`
}
export function nearestCapture(trend,time) {
  return trend.reduce((best,p,i)=>Math.abs(p.time-time)<Math.abs(trend[best].time-time)?i:best,0)
}
export function stepCapture(index,key,length) {
  const delta={ArrowLeft:-1,ArrowRight:1,Home:-Infinity,End:Infinity}[key]
  return delta===undefined?index:Math.max(0,Math.min(length-1,index+delta))
}
export function linePoints(trend,side=0) {
  if(!trend.length)return ''
  const start=trend[0].time,span=Math.max(1,trend.at(-1).time-start)
  return trend.map(p=>`${(p.time-start)/span*100},${side?p.chance:100-p.chance}`).join(' ')
}

// Other pairings, canonical home/away order; v2 when captured, otherwise public v1.
export function leagueMatchupData(data,week,key) {
  if(Number(data.matchup_id)!==Number(week))return null
  const entry=data.league?.find(e=>`${e.home.id}-${e.away.id}`===key)
  if(!entry||entry.error)return null
  const model=entry.v2||entry
  const history=new Map((entry.history||[]).map(d=>[d.date,d])),forecast=new Map((model.days||[]).map(d=>[d.date,d]))
  let totals=Array.isArray(entry.scores)?[...entry.scores]:[null,null]
  const days=(model.days||[]).map((d,i)=>{totals=totals.map((v,s)=>Number.isFinite(v)&&Number.isFinite(d.expected?.[s])?v+d.expected[s]:null);return {...d,players:[[],[]],ours:totals[0],theirs:totals[1],chance:i===model.days.length-1?model.chance:null}})
  if(days.length){days.at(-1).ours=model.projected_totals?.[0];days.at(-1).theirs=model.projected_totals?.[1]}
  const performance=[...new Set([...history.keys(),...forecast.keys()])].sort().map(date=>{
    const h=history.get(date),f=forecast.get(date),state=f?.state||(date<data.date?'final':'projected')
    return {date,state,projection:(entry.v2?h?.projection_v2:h?.projection)??(entry.v2?entry.daily_projections?.v2?.[date]:entry.daily_projections?.v1?.[date]),actual:h?.actual||[null,null],baseline:h?.expectation_basis==='frozen_counting_starters'?h.expected:null,counting_expected:h?.expected,expectation_basis:h?.expectation_basis||'legacy_aggregate',average:h?.average||[null,null],games:f?.games||h?.games||[null,null],
      expectation_coverage:h?.expectation_coverage,players:(h?.players||[[],[]]).map(side=>side.map(p=>({...p,actual:p.points,pregame_expected:p.pregame?p.expected:null}))) }
  })
  return {...data,version:entry.v2?'scenario-v2':'scenario-v1',teams:[entry.home.name,entry.away.name],team_ids:[entry.home.id,entry.away.id],scores:entry.scores,days,performance,
    league:[{...entry,ours:true}],swings:[],captures:leagueCaptures(data,key,entry),history:[],streaming:data.streaming?.league?.[key]||null,trials:model.trials,margin_80:model.margin_80,error:null}
}
