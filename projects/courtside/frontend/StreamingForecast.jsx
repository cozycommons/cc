import React from 'react'
import {SheetRow} from './ui/Sheet'
import {streamingTeamLine,rivalSpotsLine,rivalSpotsDays,streamingOdds,addsLeft} from './streaming-view.js'
import {signedFantasy} from './analytics-format.js'
import {weekday} from './analytics-format.js'
// The odds themselves sit beside the roster-only odds in the hero; this row says what they assume.
export default function StreamingForecast({data}){
 const s=data.streaming
 if(!s?.teams?.length)return null
 const ours=s.perspective!=='league',names=ours?['Us',data.teams?.[1]||'Opponent']:[0,1].map(i=>data.teams?.[i]||`Team ${i+1}`),lines=s.teams.map((t,i)=>streamingTeamLine(t,names[i]))
 // The row is one short line (each side's stream points, our adds left); every basis line opens in the sheet.
 const pts=t=>t?.points==null?'?':signedFantasy(t.points),left=addsLeft(s.teams[0]),short=`${names[0]} ${pts(s.teams[0])} · ${ours?'them':names[1]} ${pts(s.teams[1])}${ours&&left!=null?` · ${left} add${left===1?'':'s'} left`:''}`
 if(ours&&left===0&&s.teams.every(t=>Math.abs(t?.points??1)<0.05))return null
 return <div className="cs-sheetrows"><SheetRow title={s.status==='estimate'?'Forecast streaming credit':'Forecast streaming credit · not enough history'} detail={short} sheetTitle="Streaming estimate">
 {lines.map((line,i)=><p key={s.teams[i].team_id}><b>{line}</b></p>)}
 {s.projected_totals&&<p>Ends ~{s.projected_totals.join('–')} with streams{s.roster_totals?`, ~${s.roster_totals.join('–')} roster only`:''}</p>}
 <RivalSpots spots={s.rival_spots_v1}/>
 <p className="cs-muted">{ours?'Ours is the current add-path-v1 plan when it matches this forecast, else trailing habits like everyone else. ':''}Trailing habits: each manager's average adds over the last 28 days minus adds already used, times replayed gain per add. Simple samples are added minus dropped points and run high. streaming-v1, unproven.</p>
 </SheetRow></div>
}
// rival-spots-v1 beside streaming-v1: each rival's expected stream points per remaining day. Shadow; no odds read it.
function RivalSpots({spots}){
 const rows=(spots?.teams||[]).filter(t=>t?.days?.length)
 if(spots?.status!=='estimate'||!rows.length)return null
 const odds=streamingOdds(spots)
 return <>{rows.map(t=><div key={t.team_id}><p><b>{rivalSpotsLine(t)}</b></p><div className="cs-rival-days" role="img" aria-label={`${t.name}: expected stream points by day`}>{rivalSpotsDays(t).map(d=><span key={d.date} title={`${d.date} · ${d.empty} empty starts · +${d.points}`}><i style={{height:`${d.pct}%`}}/><small>{weekday(d.date)}</small></span>)}</div></div>)}
 {spots.projected_totals&&<p>Ends ~{spots.projected_totals.join('–')} on rival spots{odds?` · ${odds.join('–')}`:''}</p>}
 <p className="cs-muted">rival-spots-v1, shadow: rivals' add rates on empty-start days, pooled toward the league; points only on their own empty starts.</p></>
}
