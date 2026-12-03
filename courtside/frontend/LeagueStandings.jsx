import React from 'react'
import {Card,SectionHead,Loading,Blocked} from './ui'
import {privateSeason} from './season-view.js'
import {UpdatedView} from './Updated'

const points = value => Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '—'
const record = ([w,l,t]) => [w,l,...(t?[t]:[])].join('–')
const shortDate = date => new Date(date+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric'})

export function Bar({value,max,tone='for'}) {
 return <span className="cs-stat-track" aria-hidden="true"><i data-tone={tone} style={{width:`${Math.max(0,value)/max*100}%`}}/></span>
}

export function DivergingBar({left=0,right=0,max=1}) {
 return <span className="cs-diverge" aria-hidden="true"><i data-side="left" style={{width:`${left/max*50}%`}}/><i data-side="right" style={{width:`${right/max*50}%`}}/></span>
}

function ScoringScatter({teams,ours}) {
 const rows=teams.filter(t=>Number.isFinite(t.pf)&&Number.isFinite(t.pa))
 if(!rows.length)return <p className="cs-muted">Points totals unavailable.</p>
 const values=rows.flatMap(t=>[t.pf,t.pa])
 const span=Math.max(100,Math.max(...values)-Math.min(...values))
 const lo=Math.floor((Math.min(...values)-span*.08)/100)*100
 const hi=Math.ceil((Math.max(...values)+span*.08)/100)*100
 const x=v=>50+235*(v-lo)/(hi-lo), y=v=>143-120*(v-lo)/(hi-lo)
 const avg=k=>rows.reduce((total,t)=>total+t[k],0)/rows.length
 return <svg className="cs-scoring-plot" viewBox="0 0 315 183" role="img"
  aria-label={`Points for versus points against. Dashed lines mark league averages. ${rows.map(t=>`${t.name}: ${points(t.pf)} for, ${points(t.pa)} against`).join('; ')}`}>
  <path className="cs-scoring-axis" d="M50 23V143H285"/>
  <path className="cs-scoring-average" d={`M${x(avg('pf'))} 23V143M50 ${y(avg('pa'))}H285`}/>
  <text x="50" y="14">Points against</text>
  <text x="42" y="28" textAnchor="end">{points(hi)}</text>
  <text x="42" y="146" textAnchor="end">{points(lo)}</text>
  <text x="50" y="159" textAnchor="middle">{points(lo)}</text>
  <text x="285" y="159" textAnchor="middle">{points(hi)}</text>
  <text x="285" y="176" textAnchor="end">Points for</text>
  {[...rows].sort((a,b)=>Number(a.id===ours)-Number(b.id===ours)).map(t=><g key={t.id} className={t.id===ours?'cs-scoring-ours':undefined}>
   <circle cx={x(t.pf)} cy={y(t.pa)} r={t.id===ours?6:4}><title>{t.name} · {record(t.record)} · {points(t.pf)} PF · {points(t.pa)} PA</title></circle>
   {t.id===ours&&<text x={x(t.pf)} y={y(t.pa)-10} textAnchor="middle">Us</text>}
  </g>)}
 </svg>
}

function WeeklyScoring({weeks,ours}) {
 const max=Math.max(1,...weeks.flatMap(w=>[w.pf,w.pa??0,w.average]))
 const allPlay=weeks.reduce((acc,w)=>acc.map((v,i)=>v+w.all_play[i]),[0,0,0])
 const expected=weeks.reduce((total,w)=>total+(w.all_play[0]+w.all_play[2]/2)/w.all_play.reduce((a,b)=>a+b),0)
 const complete=weeks.length&&weeks.length===ours?.record.reduce((a,b)=>a+b)
 const actual=ours?ours.record[0]+ours.record[2]/2:null
 return <Card><SectionHead title="Weekly scoring" detail={`${weeks.length} completed weeks`}/>
  {!weeks.length?<p className="cs-muted">No complete weekly scorecards saved.</p>:<>
   <div className="cs-scoring-legend"><span data-key="for">PF</span><span data-key="against">PA</span><span data-key="average">League average</span></div>
   <ul className="cs-chart-list">{weeks.map(w=><li className="cs-week-scoring" key={w.week}>
    <b>W{w.week}</b><div className="cs-week-bars" title={`League average ${points(w.average)}`}>
     <Bar value={w.pf} max={max}/><Bar value={w.pa??0} max={max} tone="against"/><i style={{left:`${w.average/max*100}%`}}/>
    </div><span>{points(w.pf)} / {points(w.pa)}</span>
   </li>)}</ul>
   <div className="cs-luck">
    <div><strong>{record(allPlay)}</strong><small>All-play record</small></div>
    {!!complete&&<div><strong>{actual} / {expected.toFixed(1)}</strong><small>Actual / all-play expected wins</small></div>}
   </div>
   {!!complete&&<div className="cs-week-bars"><Bar value={actual} max={weeks.length}/><Bar value={expected} max={weeks.length} tone="against"/></div>}
   <small className="cs-muted">All-play compares our score with every other team each week.</small>
  </>}
 </Card>
}

export default function LeagueStandings({data,error,liveStandings,forecastDetails}) {
 const savedStandings=data?.standings
 const standings=liveStandings&&(!savedStandings||Date.parse(liveStandings.as_of)>=Date.parse(savedStandings.as_of))
  ?liveStandings:savedStandings
 const teams=standings?.teams||[], ours=teams.find(t=>t.id===standings?.our_team_id)
 const rank=teams.indexOf(ours)+1
 const forecast=privateSeason(data,'balanced')
 const chance=forecast.teams.find(t=>t.id===ours?.id)?.playoff_pct
 const rounds=(data?.calendar||[]).slice(standings?.regular).filter((_,i)=>i%standings?.round_length===0)
 const end=round=>data.calendar[round.week+standings.round_length-2]?.end
 return <>
  <Card className="cs-league-hero">
   <div className="cs-league-eyebrow"><span>League</span><UpdatedView time={Date.parse(standings?.as_of)} label="Standings updated"/></div>
   {ours?<><h1>#{rank} <span>{rank<=standings.playoffs?'In playoff position':'Outside the playoff cut'}</span></h1>
    <div className="cs-league-hero-meta"><b>{record(ours.record)}</b><span>Top {standings.playoffs} advance</span><span>{standings.regular} regular weeks</span></div>
    {Number.isFinite(chance)&&<div className="cs-playoff-meter"><span><b>{Math.round(chance)}%</b> playoff forecast</span><Bar value={chance} max={100}/><UpdatedView time={Date.parse(forecast.promoted?data.forecast?.captured_at:data.captured_at)} label="Forecast"/></div>}
    {!!rounds.length&&<small className="cs-muted">{rounds.map(r=>`${shortDate(r.start)}–${shortDate(end(r))}`).join(' · ')}, {rounds[0].start.slice(0,4)}</small>}
   </>:<><h1>League standings</h1>{!data&&!error?<Loading/>:<Blocked reason={error||data?.error||'Standings capture unavailable'}/>}</>}
  </Card>
  {teams.length>0&&<><div className="cs-league-chart-grid">
   <Card><SectionHead title="Standings" detail="Win rate · season points"/>
    <table className="cs-standings"><thead><tr><th scope="col">Team</th><th scope="col">W–L</th><th scope="col">PF</th><th scope="col">PA</th></tr></thead>
     <tbody>{teams.map((t,i)=><tr key={t.id} className={[t.id===ours?.id?'cs-row-ours':'',i===standings.playoffs?'cs-row-cut':''].join(' ')}>
      <th scope="row"><span className="cs-standings-name"><small>{i+1}</small><b>{t.name}</b></span><Bar value={t.win_pct} max={1} tone={t.id===ours?.id?'for':'neutral'}/></th>
      <td>{record(t.record)}</td><td>{points(t.pf)}</td><td>{points(t.pa)}</td>
     </tr>)}</tbody>
    </table>
    <small className="cs-muted">Dashed line marks the playoff cut.</small>
    <details className="cs-standings-forecast">
     <summary className="cs-sheetrow"><b>Playoff forecasts</b><span className="cs-sheetrow-chev" aria-hidden="true">›</span></summary>
     {forecastDetails}
    </details>
   </Card>
   <Card><SectionHead title="Points for vs against" detail="Season totals"/><ScoringScatter teams={teams} ours={ours?.id}/>
    <small className="cs-muted">Dashed lines mark league averages.</small></Card>
  </div><WeeklyScoring weeks={savedStandings?.weeks||[]} ours={ours}/></>}
 </>
}
