import React,{useRef,useState} from 'react'
import {PlayerChip,number} from './ui'
import {Sheet} from './ui/Sheet'
import {Spark} from './PlayerSheet'
import {planView,planSide} from './plan-view.js'
import {proTeam} from './roster-view.js'
import {signedFantasy,weekday} from './analytics-format.js'
import {basisLabel} from './radar-view.js'
import {rowId} from './player-verdict.js'
import {NeedMark,WhatIfBars} from './WhatIf'
import {needFor,swapFor} from './whatif-view.js'
const dayName=(date,today)=>date===today?'Today':weekday(date)
const games=(n,date,today)=>`${n??'?'} g from ${dayName(date,today)}`
// ◐: a game on the second night of a back-to-back (marked, not priced; docs/back-to-back.md).
const mark=(v,second)=>v==null?'?':v?second?'◐':'●':'–'
const gamesDetail=(n,b2b)=>`${n??'?'} g${b2b?` · ${b2b} b2b`:''}`
// One side of a step: who, health, both projections as the app labels them, recent form and takes.
function Side({title,side:v,date,today,n}){const h=v.health,l=v.last5
 return <section className="cs-plan-side"><h3>{title}</h3><PlayerChip player={v.player} detail={[proTeam(v.player),games(n,date,today)].filter(Boolean).join(' · ')}/>
 <span className={h.hurt?'cs-down':undefined}>{h.label}{h.type?` · ${h.type}`:''}{h.backLabel?` · back ${h.backLabel}`:''}</span>
 <span>ESPN {number(v.player.espn_projection??v.player.projection)}{v.player.espn_projection!=null&&<> · Autopilot {number(v.player.projection)}</>} · Courtside {number(v.player.private_ppg)}</span>
 {v.player.hold_list&&<span className={v.player.hold_list.hold?'cs-down':undefined}>{v.player.hold_list.hold?'On hold list':'Not on hold list'} · {v.player.hold_list.reason}</span>}
 <span>{l?`Last ${l.games} · ${number(l.fpts)} FPTS · ${number(l.minutes)} min`:'Box lines not captured'}</span><Spark line={v.fpts} label="Fantasy points per game" unit="FPTS"/>
 {(v.trend||v.takes.length>0)&&<small className="cs-muted">Eye test, not in decisions{[v.trend,...v.takes].filter(Boolean).map(e=><span key={e} className="cs-block">{e}</span>)}</small>}</section>}
// The why behind one planned swap, in its own sheet: both players, then each matchup day from the swap on.
function StepSheet({step:s,view,feeds,today,onClose,whatif}){
 return <Sheet open={!!s} onClose={onClose} title={s?`${dayName(s.date,today)} · drop ${s.drop.name}, add ${s.add.name}`:''} closeLabel="Close plan step">{s&&<div className="cs-sheet-body">
 {s.skip&&<p><b>Skip</b> · {s.skip}</p>}
 <p><b>Step {signedFantasy(s.gain)} pts</b> · plan {signedFantasy(view.gain)} through {view.through?weekday(view.through):'?'} · {view.version} shadow, needs your yes · {basisLabel({basis:view.basis})}</p>
 <div className="cs-plan-pair"><Side title="Add" side={planSide(s.add,feeds)} date={s.date} today={today} n={s.addGames}/><Side title="Drop" side={planSide(s.drop,feeds)} date={s.date} today={today} n={s.dropGames}/></div>
 <section><h3>This matchup</h3><table className="cs-table cs-plan-days"><thead><tr><th>Day</th><th title={s.add.name}>Add</th><th title={s.drop.name}>Drop</th><th title="Credited starts, whole plan, and the change over holding">Starts</th><th title="Credited points the whole plan gains over holding">Pts</th></tr></thead>
 <tbody>{s.days.map(d=><tr key={d.date}><td>{dayName(d.date,today)}</td><td>{mark(d.add,d.addSecond)}</td><td>{mark(d.drop,d.dropSecond)}</td><td>{d.starts??'?'}{d.startsGained>0?` (+${d.startsGained})`:d.startsGained<0?` (${d.startsGained})`:''}</td><td>{signedFantasy(d.pointsGained)}</td></tr>)}</tbody></table>
 <small className="cs-muted">● game, ◐ second night of a back-to-back, – none. Starts and points are the whole plan against holding; the step gain prices its own day.</small></section>
 <WhatIfBars whatif={whatif}/>
 {s.gain_basis&&<small className="cs-muted">{s.gain_basis} {view.label}</small>}</div>}</Sheet>}
// The hero opens the saved path. Each step opens its supporting evidence.
export default function AddPlan({radar,simulation,eye,now}){
 const [open,setOpen]=useState(null),opener=useRef(null)
 const view=planView(radar,simulation,now),today=radar.date,feeds={radar,simulation,eye},step=view.steps.find(s=>s.key===open)||null
 if(!view.steps.length)return null
 const eligible=view.steps.filter(s=>!s.skip),rejected=view.steps.filter(s=>s.skip)
 const renderStep=s=><button key={s.key} type="button" id={rowId.plan(s.key)} className="cs-plan-step" aria-haspopup="dialog" onClick={e=>{opener.current=e.currentTarget;setOpen(s.key)}}>
  <span className="cs-plan-swap"><span><i aria-hidden="true">−</i><PlayerChip player={s.drop} detail={[proTeam(s.drop),gamesDetail(s.dropGames,s.dropB2b)].filter(Boolean).join(' · ')}/><NeedMark need={needFor(radar,s.drop)}/></span><span><i aria-hidden="true">+</i><PlayerChip player={s.add} detail={[proTeam(s.add),gamesDetail(s.addGames,s.addB2b)].filter(Boolean).join(' · ')}/></span></span>
  <b>{s.skip?'Skip':signedFantasy(s.gain)}</b><small>{dayName(s.date,today)}</small>{s.skip&&<small className="cs-muted cs-step-skip">{s.skip}</small>}</button>
 return <><div className="cs-moves-head"><b>Saved path</b><small>Points</small><small>Day</small></div>
 {eligible.map(renderStep)}
 {rejected.length>0&&<details className="cs-plan-skipped"><summary><small>Skip · {rejected.length} saved {rejected.length===1?'move':'moves'}</small></summary>{rejected.map(renderStep)}</details>}
 <StepSheet step={step} view={view} feeds={feeds} today={today} whatif={step&&swapFor(radar,step.add,step.drop,step.date)} onClose={()=>{setOpen(null);opener.current?.focus?.()}}/></>
}
