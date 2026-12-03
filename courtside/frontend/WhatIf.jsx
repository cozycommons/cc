import React from 'react'
import {signedFantasy,weekday} from './analytics-format.js'
import {number} from './ui'
import {whatifBars} from './whatif-view.js'
// The positional-need mark (whatif-view.js needFor): one chip, no sentence. Its evidence is NeedDots.
// short drops "Only" for a narrow cell (the not-playing strip).
export const NeedMark=({need,short})=>need?<span className="cs-chip cs-need" title={need.text}>{short?need.text.replace(/^Only /,''):need.text}</span>:null
// Per remaining matchup day: filled = the only player for a slot (labeled), ring = plays but others cover, dash = no game.
export const NeedDots=({need})=>need?<span className="cs-need-dots" aria-label={`${need.text} evidence`}>{need.days.map(d=><span key={d.date} title={`${weekday(d.date)}${d.slots.length?` · only ${d.slots.join('/')}`:d.state==='plays'?' · covered':' · no game'}`}>
 {d.state==='none'?<i className="cs-need-none" aria-hidden="true">–</i>:<i className={`cs-dot${d.state==='only'?' cs-dot--neg':''}`}/>}<small>{d.slots.length?d.slots.join('/'):d.day}</small></span>)}</span>:null
// One exact swap, day by day: light bar before, dark bar after (red when lower), the change, starts and the slot
// types emptied (red) or newly covered. Totals: this matchup, rest of season per game against ESPN's number.
export function WhatIfBars({whatif}){const v=whatifBars(whatif);if(!v)return null
 return <section className="cs-wi" aria-label="What-if by day"><h3>Each day, before → after<small>whatif-v1</small></h3>
 {v.rows.map(r=><span key={r.date} className={`cs-wi-row${r.swapped?'':' cs-wi-row--before'}`} title={r.title}><small>{r.day}</small>
  <span className="cs-wi-bars"><i className="cs-wi-bar cs-wi-bar--before" style={{width:`${r.before}%`}}/><i className={`cs-wi-bar${r.delta<0?' cs-wi-bar--down':''}`} style={{width:`${r.after}%`}}/></span>
  <b className="cs-wi-num">{r.swapped?signedFantasy(r.delta):'·'}</b><small className="cs-wi-num">{r.starts}</small>
  <span className="cs-wi-slots">{r.emptied.map(s=><span key={`e${s}`} className="cs-chip cs-tone--danger">{s} –</span>)}{r.filled.map(s=><span key={`f${s}`} className="cs-chip cs-tone--success">{s} +</span>)}</span></span>)}
 <span className="cs-wi-total"><b>{signedFantasy(v.total)}</b><small>matchup</small><b>{signedFantasy(v.perGame)}</b><small>/game{Number.isFinite(v.espn)?` · ESPN ${signedFantasy(v.espn)}`:''}{Number.isFinite(v.bar)?` · bar ${number(v.bar)}`:''}</small></span>
 {(v.drop?.flags?.length>0||v.illegal)&&<span className="cs-wi-flags">{v.illegal&&<span className="cs-chip cs-tone--danger">{v.illegal}</span>}{(v.drop?.flags||[]).map(f=><span key={f} className="cs-chip">{f}</span>)}</span>}</section>}
