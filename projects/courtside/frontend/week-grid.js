// Home's week grid: who on the roster plays each matchup day and which games count. Display only.
// sim: /api/simulation (schedule: date -> pro team ids, from the cached season schedule; performance:
// per day, our credited starters, side 0). players: lineupView players (today's ESPN roster, radar team).
// A cell is counted (played and credited with minutes), sat (played but nothing counted: bench, out,
// or a credited start without minutes), start (upcoming, in the forecast's credited lineup), bench
// (upcoming, not credited) or null with no game. A day missing from the schedule is unknown, not off.
// Rows follow today's roster, then anyone credited earlier this matchup who has since been dropped.
import {dayBars} from './home-view.js'
import {planView} from './plan-view.js'
const PLAYED=['in','post']
const minutes=p=>Number(p?.box?.min)>0
export function weekGrid(sim,players=[],{today,slots}={}){
 const schedule=sim?.schedule
 if(!schedule||!sim?.matchup_start||!sim?.through)return null
 const dates=[],first=new Date(`${sim.matchup_start}T12:00:00Z`),last=new Date(`${sim.through}T12:00:00Z`)
 for(let d=first;d<=last;d=new Date(+d+864e5))dates.push(d.toISOString().slice(0,10))
 const now=today||sim.date,byDay=new Map((sim.performance||[]).map(d=>[d.date,new Map((d.players?.[0]||[]).map(p=>[p.id,p]))]))
 const played=(date,credit,p)=>date<now||date===now&&PLAYED.includes((credit?.game||p.game)?.state)
 const rows=players.map(p=>({player:p,cells:dates.map(date=>{
  const teams=schedule[date]
  if(!teams||!Number.isFinite(p.team))return 'unknown'
  if(!teams.includes(p.team))return null
  const credit=byDay.get(date)?.get(p.id)
  return played(date,credit,p)?credit&&minutes(credit)?'counted':'sat':credit?'start':'bench'
 })}))
 // Players who started for us earlier this matchup and have since left the roster keep their row, so a
 // swap never erases the days they counted. Their cells show only the days they were credited.
 const here=new Set(players.map(p=>p.id)),gone=new Map()
 for(const [date,credited] of byDay)if(date<=now)for(const p of credited.values())if(!here.has(p.id)&&!gone.has(p.id))gone.set(p.id,p)
 for(const p of gone.values())rows.push({player:{id:p.id,name:p.name,departed:true},cells:dates.map(date=>{
  const credit=byDay.get(date)?.get(p.id)
  return !credit||date>now?null:played(date,credit,credit)?minutes(credit)?'counted':'sat':'start'
 })})
 // A day's starts that count: credited players, less credited starts whose game passed without minutes.
 const days=dates.map(date=>{const credited=byDay.get(date);return {date,today:date===now,past:date<now,off:Array.isArray(schedule[date])&&!schedule[date].length,
  starts:credited?[...credited.values()].filter(p=>!PLAYED.includes(p.game?.state)||minutes(p)).length:null}})
 return {dates:days,rows,slots:Number.isFinite(slots)&&slots>0?slots:null}
}
// Remaining matchup days a pickup or drop plays, for the stream rows: today on, by team id only.
export function gameDays(sim,team,today){
 const schedule=sim?.schedule
 if(!schedule||!Number.isFinite(team))return null
 return Object.keys(schedule).sort().filter(d=>d>=(today||sim.date)).map(date=>({date,today:date===(today||sim.date),game:schedule[date].includes(team)}))
}
// Home's streaming week: per matchup day, credited starts against the starting slots (open starts are what
// a stream can fill), each side's points (actual once scored, else expected; dayBars' rule) and where
// add-path's planned adds land, with players sorted by games left then value. Display only; the plan
// stays Moves'. radar: /api/radar (add_plan); sim.back_to_back: second-night team ids per date.
const OUT=['OUT','INJURY_RESERVE']
export function weekView(sim,players=[],{today,slots,radar}={}){
 const g=weekGrid(sim,players,{today,slots})
 if(!g)return null
 const now=today||sim.date,bars=new Map(dayBars(sim.performance,sim.days).map(b=>[b.date,b])),perf=new Map((sim.performance||[]).map(d=>[d.date,d]))
 const steps=planView(radar,sim).steps.filter(s=>!s.skip),b2b=sim.back_to_back||{}
 const days=g.dates.map(d=>{const bar=bars.get(d.date),day=perf.get(d.date),open=g.slots&&!d.off&&d.starts!==null?Math.max(0,g.slots-d.starts):null
  return {...d,open,
   points:bar?{ours:bar.values[0],theirs:bar.values[1],expected:bar.expected,scored:bar.hatched.map(h=>!h)}:null,
   starters:(day?.players?.[0]||[]).map(p=>({id:p.id,name:p.name,expected:p.pregame_expected??p.expected??null,actual:p.actual??null,game:p.game||null})),
   leftOut:day?.lineup?.[0]?.left_out||[],
   plan:steps.filter(s=>s.date===d.date).map(s=>({key:s.key,add:s.add,drop:s.drop,gain:s.gain,b2b:Number.isFinite(s.add?.team)&&(b2b[d.date]||[]).includes(s.add.team)}))}})
 const value=p=>Number.isFinite(p.v2)?p.v2:-Infinity
 const rows=g.rows.map(r=>({...r,left:r.cells.filter((c,i)=>g.dates[i].date>=now&&c&&c!=='unknown').length,
  muted:r.player.departed||OUT.includes(r.player.health||r.player.injury)||r.player.slot_name==='IR'}))
  .sort((a,b)=>b.left-a.left||value(b.player)-value(a.player))
 const high=Math.max(1,...days.flatMap(d=>d.points?[d.points.ours,d.points.theirs,...(d.points.expected||[])]:[]).filter(Number.isFinite))
 return {days,rows,slots:g.slots,high}
}
