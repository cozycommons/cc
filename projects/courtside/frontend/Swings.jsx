import React from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {Card,SectionHead,Loading,number} from './ui'
import {swingLabel,swingSummary,signed,seasonHighlights} from './swing-view.js'
import {SheetRow} from './ui/Sheet'
const stamp=value=>new Date(value).toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})
export function SwingItem({swing,decision=false,expanded=false}){
 const value=swing.decision_value,delta=decision?value?.chance_delta_pp:swing.chance_delta_pp
 return <details className="cs-swing-item" open={expanded||undefined}><summary><span><b>{swingSummary(swing)}</b><small>{stamp(swing.captured_at)} · {swingLabel(swing.primary)}{swing.bundled?' · bundled':''}</small></span><strong>{signed(delta)}<small> pp</small></strong></summary><div className="cs-swing-body"><p>{swing.chance_before}% → {swing.chance}%{swing.bundled?` across ${number(swing.gap_minutes)} min`:''} · matchup {swing.matchup_id}</p>{swing.causes?.map((c,i)=><p key={i}>{c.side===0?'Us':'Them'} · {c.name?`${c.name} · `:''}{swingLabel(c.kind)} · {signed(c.points)} pts{c.date?` · ${c.date.slice(5)}`:''}<small>{c.change}{c.status_before!==undefined?` · ${c.status_before||'?'} → ${c.status_after||'?'}`:''}</small></p>)}{value&&<p>Decision value · {Number.isFinite(value.chance_delta_pp)?`${signed(value.chance_delta_pp)} pp for us`:value.blocked_reason}<small>{value.label}{Number.isFinite(value.mc_se_pp)?` · MC error ${value.mc_se_pp} pp`:''} · {value.basis||'Saved inputs incomplete'}</small></p>}<small>Points describe changes in expected totals. Clock / projection includes residual forecast changes; points do not add up to odds.</small></div></details>
}
export function SwingList({swings=[]}){
 return <div className="cs-sheetrows cs-swing-list"><SheetRow title="Big swings" detail={`Win chance moved 5+ points${swings.length?'':' · none saved yet'}`} meta={swings.length} sheetTitle={`Big swings · ${swings.length}`}><div>{[...swings].reverse().map(s=><SwingItem key={s.captured_at} swing={s}/>)}</div></SheetRow></div>
}
export default function SeasonSwings(){
 const {data,error}=useAnalyticsFeed('/api/swings'),highlights=seasonHighlights(data?.swings)
 return <Card><SectionHead title="Season swings"/>{!data&&!error?<Loading/>:error?<p className="cs-muted">Swing log unavailable</p>:<div className="cs-sheetrows"><SheetRow title="Biggest swings" detail="The moments that moved a matchup most">{!highlights.biggest.length?<p className="cs-muted">No saved swings yet</p>:<><h3>Biggest swings</h3>{highlights.biggest.map(s=><SwingItem key={`${s.matchup_id}-${s.captured_at}`} swing={s}/>)}<h3>Decision values</h3><p className="cs-muted">Uncalibrated estimates · positive favors us</p>{highlights.decisions.length?highlights.decisions.map(s=><SwingItem key={`${s.matchup_id}-${s.captured_at}`} swing={s} decision/>):<p className="cs-muted">No matched decisions with complete saved inputs yet</p>}</>}</SheetRow></div>}</Card>
}
