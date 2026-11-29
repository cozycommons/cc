import React,{createContext,useContext,useCallback,useRef,useState} from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {PlayerChip,number} from './ui'
import {PlayerDetail} from './Roster'
import {sheetView} from './player-sheet.js'
import {playerVerdict} from './player-verdict.js'
import {gameLine} from './roster-view.js'
import {Sheet} from './ui/Sheet'
import {AxesStrip} from './AxesStrip'
import {playerAxes} from './axes-view.js'
import {TagEvidence,NewsTag,AbsenceTag,LimboTag} from './TagEvidence'
import {NeedMark,NeedDots} from './WhatIf'
import LimboPanel from './LimboPanel'
import {PlayerReliability} from './Reliability'
import {ValueReadSection} from './ValuePlot'
import {valueReadRow} from './value-read-view.js'
const Open=createContext(null)
export const usePlayerSheet=()=>useContext(Open)
// A player row opens the sheet; outside a provider (Kit, League) it stays a plain chip.
export function PlayerButton({player,className,children}){const open=useContext(Open);if(!open||!player)return children;return <button type="button" className={`cs-player-open${className?` ${className}`:''}`} aria-haspopup="dialog" onClick={e=>{e.preventDefault();e.stopPropagation();open(player,e.currentTarget)}}>{children}</button>}
// A verdict link closes the sheet first; the page stays scroll-locked until the dialog is closed, so the
// row is revealed from onClose instead of returning focus to the opener.
export function PlayerSheetProvider({children}){const [player,setPlayer]=useState(null),opener=useRef(null),pending=useRef(null),open=useCallback((p,from)=>{opener.current=from;setPlayer(p)},[])
 const close=()=>{setPlayer(null);const target=pending.current;pending.current=null;if(target)requestAnimationFrame(()=>reveal(target));else opener.current?.focus?.()}
 return <Open.Provider value={open}>{children}<PlayerSheet player={player} onClose={close} onLink={target=>{pending.current=target;setPlayer(null)}}/></Open.Provider>}
// A verdict's source row: a row that opens its own sheet is tapped; a disclosure row is opened with every
// disclosure around it, then brought into view. A row inside a closed sheet (Moves' other pickups and
// trade ideas) opens that sheet first through the SheetRow just before its dialog.
function reveal(id){const row=document.getElementById(id);if(!row)return;if(row.classList.contains('cs-sheetrow')){row.scrollIntoView({block:'center'});row.click();return}
 const sheet=row.closest('dialog.cs-sheet');if(sheet&&!sheet.open)sheet.previousElementSibling?.click?.()
 for(let d=row.closest('details');d;d=d.parentElement?.closest('details'))d.open=true;requestAnimationFrame(()=>{row.scrollIntoView({behavior:'smooth',block:'start'});(row.querySelector('summary')||row).focus?.({preventScroll:true})})}
// Oldest game left, newest right, on its own 0-to-high scale; the dot is the latest played game, floor ticks are DNPs.
export function Spark({line,label,unit}){if(!line)return <small className="cs-muted">Two box lines needed</small>
 return <div className="cs-sheet-spark"><svg viewBox="0 0 120 32" preserveAspectRatio="none" role="img" aria-label={`${label}: ${line.games} games, mean ${number(line.mean)} ${unit}${line.dnps?`, ${line.dnps} DNP`:''}`}><polyline points={line.points} fill="none" stroke="var(--cs-team-home)" strokeWidth="2" vectorEffect="non-scaling-stroke"/>{line.dnp.map(x=><line key={x} x1={x} x2={x} y1="29" y2="32" stroke="var(--cs-muted)" strokeWidth="2" vectorEffect="non-scaling-stroke"/>)}</svg><i className="cs-sheet-dot" style={{left:`${line.last.x/120*100}%`,top:`${line.last.y/32*100}%`}}/></div>}
// The verdict restates the decision a Home surface already made and links to that row.
export function Verdict({verdict:d,onLink}){if(!d)return <section className="cs-verdict"><small className="cs-muted">Checking Moves…</small></section>
 return <section className="cs-verdict" aria-label="Verdict"><p className="cs-verdict-head"><span className={`cs-chip cs-tone--${d.tone}`}>{d.verdict}</span>{d.link&&onLink&&<button type="button" className="cs-verdict-link" onClick={()=>onLink(d.link.target)}>{d.link.label} →</button>}</p>
 {d.why.length>0&&<ul className="cs-verdict-why">{d.why.map(w=><li key={w}>{w}</li>)}</ul>}{(d.caveat||d.unknown.length>0)&&<small className="cs-muted cs-block">{[d.caveat,d.unknown.length&&`Unknown: ${d.unknown.join(', ')}`].filter(Boolean).join(' · ')}</small>}</section>}
// The sheet body, separate from the dialog so it renders without a DOM.
export function SheetBody({view:v,titleId,verdict,onLink,axes,valueRead}){const h=v.health,games=v.recent.filter(r=>!r.dnp).length
 return <><header className="cs-sheet-head"><span id={titleId}><PlayerChip player={v.player} detail={[v.player.pos,gameLine(v.player)].filter(Boolean).join(' · ')||undefined}/></span></header>
 {axes&&<AxesStrip axes={axes}/>}
 {v.tag&&<details className="cs-sheet-tag"><summary><span className={`cs-chip cs-tag cs-tone--${v.tag.tone}`} title={v.tag.title}>{v.tag.text}</span></summary><TagEvidence tag={v.tag}/></details>}
 {v.need&&<details className="cs-sheet-tag"><summary><NeedMark need={v.need}/></summary><NeedDots need={v.need}/></details>}
 {verdict!==undefined&&<Verdict verdict={verdict} onLink={onLink}/>}
 {valueRead&&<ValueReadSection row={valueRead.row} par={valueRead.par}/>}
 <p className={`cs-sheet-health${h.hurt?' cs-sheet-health--hurt':''}`}><b>{h.label}</b>{[h.type,h.backLabel&&`back ${h.backLabel}`].filter(Boolean).map(t=><span key={t}> · {t}</span>)}{h.provisional&&<small className="cs-muted" title="ESPN injury-feed return date, provisional (docs/injury-return-dates.md)"> · provisional</small>}</p>
 {(v.news||v.absence||v.limbo)&&<p className="cs-sheet-health">{v.news&&<NewsTag tag={v.news}/>}{v.news&&v.absence&&' '}{v.absence&&<AbsenceTag tag={v.absence}/>}{(v.news||v.absence)&&v.limbo&&' '}{v.limbo&&<LimboTag tag={v.limbo}/>}</p>}
 {v.limboHold&&<LimboPanel limbo={v.limboHold}/>}
 <section><h3>Last {v.recent.length||10} · FPTS<small>{v.fpts?`last ${number(v.fpts.latest)} · avg ${number(v.fpts.mean)}${v.fpts.dnps?` · ${v.fpts.dnps} DNP`:''}`:`${games} played`}</small></h3><Spark line={v.fpts} label="Fantasy points per game" unit="FPTS"/><PlayerReliability id={v.player.id}/></section>
 <section><h3>Minutes<small>{v.minutes?`last ${number(v.minutes.latest)} · avg ${number(v.minutes.mean)}`:''}</small></h3><Spark line={v.minutes} label="Minutes per game" unit="minutes"/>{v.role&&<small className="cs-muted cs-block"><b>Role</b> · {v.role}</small>}{v.vacated&&<small className="cs-muted cs-block"><b>Vacated minutes</b> · {v.vacated} · unproven</small>}{v.trend&&<small className="cs-muted cs-block"><b>Eye test</b> · {v.trend}</small>}{v.blowouts?.length>0&&<small className="cs-muted cs-block"><b>Eye test</b> · Blowout minutes: {v.blowouts.join(' · ')}</small>}</section>
 <section><h3>Next games</h3>{v.today||v.next.length?<ul className="cs-sheet-games">{v.today&&<li><b>Today</b> {gameLine(v.player).replace(/^[A-Z]{2,4} /,'')}</li>}{v.next.map(g=><li key={g.date}>{g.label}</li>)}</ul>:<small className="cs-muted">Schedule not captured</small>}</section>
 {(v.eye.length>0||v.takes?.length>0)&&<section className="cs-muted"><h3>Eye test, not in decisions</h3>{v.eye.map(e=><span key={e} className="cs-block">{e}</span>)}{v.takes?.map((t,i)=><span key={i} className="cs-block">{t.line}{t.url&&<> · <a className="cs-detail-link" href={t.url} target="_blank" rel="noopener noreferrer">Source video</a></>}</span>)}</section>}
 {v.player.health_context&&<details className="cs-sheet-more"><summary>Role, tier and projections</summary><PlayerDetail player={v.player}/></details>}</>}
function PlayerSheet({player,onClose,onLink}){const radar=useAnalyticsFeed('/api/radar'),today=useAnalyticsFeed('/api/today'),sim=useAnalyticsFeed('/api/simulation'),eye=useAnalyticsFeed('/api/eye-test'),autopilot=useAnalyticsFeed('/api/autopilot'),trades=useAnalyticsFeed('/api/trades'),value=useAnalyticsFeed('/api/value-read')
 // No verdict until every decision feed has answered (data or error), so a late feed never flips it.
 const waiting=[radar,today,autopilot,trades].some(f=>!f.data&&!f.error),feeds={radar:radar.data,today:today.data,simulation:sim.data,eye:eye.data}
 return <Sheet open={!!player} onClose={onClose} labelledBy="cs-sheet-title" closeLabel="Close player">{player&&<SheetBody view={sheetView(player,feeds)} axes={playerAxes(player,{...feeds,autopilot:autopilot.data,lenses:trades.data?.player_lenses})} verdict={waiting?null:playerVerdict(player,{...feeds,autopilot:autopilot.data,trades:trades.data,errors:{radar:radar.error,trades:trades.error,autopilot:autopilot.error,today:today.error}})} valueRead={player&&valueReadRow(value.data,player.id)?{row:valueReadRow(value.data,player.id),par:value.data.par}:null} onLink={onLink} titleId="cs-sheet-title"/>}</Sheet>}
