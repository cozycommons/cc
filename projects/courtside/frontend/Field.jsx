import React from 'react'
import {Card,SectionHead,PlayerChip,Blocked,Loading} from './ui'
import {UpdatedView} from './Updated'
import {SheetRow} from './ui/Sheet'
import {proTeam} from './roster-view.js'
import {owned,change,last5,leaderChips,feedRows,opponentView,formPlayers,watchChips,watchTakes,watchCommand,nbaMoveRow} from './field-view.js'
import {Bar,DivergingBar} from './LeagueStandings'

const time=iso=>new Date(iso).toLocaleString([],{weekday:'short',hour:'numeric',minute:'2-digit'})
const signed=v=>Number.isFinite(v)?`${v>0?'+':''}${v.toFixed(1)}`:'—'
const Chips=({chips})=>chips.length?<span className="cs-step-flags">{chips.map(c=><span key={c.label} className={`cs-chip cs-tone--${c.tone}`} title={c.title}>{c.label}</span>)}</span>:null

function Trending({t}){
 const row=(r,up)=><li key={r.id}><PlayerChip player={r} detail={`${owned(r)} owned`}/><b className={up?'cs-up':'cs-down'}>{change(r)}</b><small>{last5(r)} FP</small></li>
 return !t.up.length&&!t.down.length?<p className="cs-muted">No ownership change saved.</p>:<div className="cs-field-cols"><ul className="cs-field-list">{t.up.map(r=>row(r,true))}</ul>{t.down.length>0&&<ul className="cs-field-list">{t.down.map(r=>row(r,false))}</ul>}</div>
}
function Leaders({rows,lastDay}){
 const window=lastDay?'next week':'this week'
 const max=Math.max(1,...rows.flatMap(r=>[r.last5,r.autopilot??0]))
 const list=items=><ul className="cs-chart-list">{items.map(r=>{
  const games=lastDay?r.games_next_week:r.games_left
  return <li className="cs-field-leader" key={r.id}>
   <PlayerChip player={r} detail={[proTeam(r),Number.isFinite(games)?`${games} games ${window}`:'Games unknown'].filter(Boolean).join(' · ')}/>
   <div className="cs-field-player-bars" title={`${last5(r)} last five; ${Number.isFinite(r.autopilot)?r.autopilot.toFixed(1):'unknown'} corrected FP/game`}>
    <Bar value={r.last5} max={max}/><Bar value={r.autopilot??0} max={max} tone="against"/></div>
   <b>{last5(r)} <small>/ {Number.isFinite(r.autopilot)?r.autopilot.toFixed(1):'—'}</small></b>
   <div className="cs-field-player-meta"><small>{owned(r)} owned {change(r)}</small><Chips chips={leaderChips(r)}/></div>
  </li>
 })}</ul>
 return <Card><SectionHead title="Top free agents" detail="FP per game"/>
  {!rows.length?<p className="cs-muted">No free agent with 3+ recent games.</p>:<>
   <div className="cs-scoring-legend"><span data-key="for">Last five</span><span data-key="against">Corrected</span></div>
   {list(rows.slice(0,4))}
   {rows.length>4&&<div className="cs-sheetrows"><SheetRow title="All free agents" meta={rows.length}>{list(rows)}</SheetRow></div>}
  </>}
 </Card>
}

function Watch({w}){
 if(!w||w.status!=='ok')return w?<Card><SectionHead title="Free agent watch"/><p className="cs-muted">{w.reason||'Unavailable'}</p></Card>:null
 const weakest=w.weakest
 const max=Math.max(1,...w.rows.map(r=>r.value),weakest?.value??0)
 return <Card><SectionHead title="Free agent watch" detail={weakest?`vs ${weakest.name} ${weakest.value.toFixed(1)} · unproven`:'unproven'}/>
  {!w.rows.length?<p className="cs-muted">Nobody the market moved on, or a rival dropped, beats our weakest droppable player.</p>:
  <ul className="cs-chart-list">{w.rows.map(r=><li className="cs-field-leader" key={r.id}>
   <PlayerChip player={{...r,team:r.pro_team}} detail={[proTeam({team:r.pro_team}),`${owned(r)} owned`].filter(Boolean).join(' · ')}/>
   <div className="cs-field-player-bars" title={`${r.value.toFixed(1)} corrected FP/game against ${weakest?.name||'our weakest'} ${weakest?.value?.toFixed(1)??'—'}`}>
    <Bar value={r.value} max={max}/><Bar value={weakest?.value??0} max={max} tone="against"/></div>
   <b>{r.value.toFixed(1)} <small>/ {weakest?.value?.toFixed(1)??'—'}</small></b>
   <div className="cs-field-player-meta"><Chips chips={watchChips(r)}/>{watchTakes(r)&&<small>{watchTakes(r)}</small>}<small><code>{watchCommand(r)}</code></small></div>
  </li>)}</ul>}
  <div className="cs-scoring-legend"><span data-key="for">Him, corrected</span><span data-key="against">Our weakest droppable</span></div>
 </Card>
}

function NbaMoves({m}){
 if(!m)return null
 const rows=(m.rows||[]).map(nbaMoveRow)
 return <Card><SectionHead title="NBA moves" detail={m.polled_at?`7 days · checked ${time(m.polled_at)}`:'not checked yet'}/>
  {!rows.length?<p className="cs-muted">No signing, trade, waiver or G League move touching this league in 7 days.</p>:
  <ul className="cs-chart-list cs-transaction-feed">{rows.map(r=><li key={r.key}>
   <div className="cs-transaction-by"><b>{r.name}</b><small>{r.teams} · {time(r.when)}</small></div>
   <div className="cs-nba-move-meta"><Chips chips={r.chips}/>{r.owned&&<span>{r.owned}</span>}</div>
   {(r.headline||r.command)&&<p className="cs-nba-move-text">{r.headline}{r.command&&<code>{r.command}</code>}</p>}
  </li>)}</ul>}
 </Card>
}

function MoveRows({rows}){
 return <ul className="cs-chart-list cs-transaction-feed">{rows.map(r=><li key={r.key}>
  <div className="cs-transaction-by"><b>{r.who}</b><small>{time(r.when)}</small></div>
  {r.moves.map((m,i)=><div key={`${m.kind}:${m.id}:${i}`} className="cs-transaction">
   <span className={`cs-chip cs-tone--${m.dir==='in'?'success':'danger'}`}>{m.kind==='WAIVER ADD'?'Claim':m.kind==='TRADE'?'Trade':m.dir==='in'?'+ Add':'− Drop'}</span>
   <b>{m.name}</b><small>{m.since}</small>
  </div>)}
 </li>)}</ul>
}

function Opponent({o,max}){
 const v=opponentView(o)
 const players=formPlayers(v)
 return <Card><SectionHead title={v.team} detail={v.label}/>
  {(v.manager||v.style)&&<small className="cs-muted">{[v.manager,v.style].filter(Boolean).join(' · ')}</small>}
  <div className="cs-scoring-legend"><span data-key="negative">Below ESPN</span><span data-key="positive">Above ESPN</span></div>
  {!players.length?<p className="cs-muted">No recent games captured.</p>:<ul className="cs-chart-list">{players.map(p=><li className="cs-opponent-player" key={p.id}>
   <PlayerChip player={p} detail={`${last5(p)} last 5 · ${Number.isFinite(p.espn)?p.espn.toFixed(0):'—'} ESPN`}/>
   {Number.isFinite(p.gap)?<DivergingBar left={Math.max(0,-p.gap)} right={Math.max(0,p.gap)} max={max}/>:<span/>}
   <b className={p.read==='hot'?'cs-up':p.read==='cold'?'cs-down':undefined}>{signed(p.gap)}</b>
  </li>)}</ul>}
  {!!v.moves.length&&<div className="cs-sheetrows"><SheetRow title="Opponent’s recent moves" meta={v.moves.length}><MoveRows rows={feedRows(v.moves)}/></SheetRow></div>}
 </Card>
}

export default function Field({data,error}){
 if(!data&&!error)return <Loading/>
 if(error||data?.error)return <Blocked reason={error||data.error}/>
 const {opponents,leaders,trending,feed,last_day:lastDay}=data
 const max=Math.max(6,...opponents.flatMap(o=>formPlayers(opponentView(o)).map(p=>Math.abs(p.gap??0))))
 const moves=feedRows(feed)
 return <>
  <NbaMoves m={data.nba_moves}/>
  <Watch w={data.fa_watch}/>
  <SectionHead title="Opponents" detail="Last five FP per game vs ESPN"/>
  {opponents.length?<div className="cs-league-chart-grid">{opponents.map(o=><Opponent key={o.label} o={o} max={max}/>)}</div>:<Card><p className="cs-muted">No opponent rosters saved.</p></Card>}
  <Leaders rows={leaders} lastDay={lastDay}/>
  <Card><SectionHead title="Add/drop feed" detail="Fantasy points since each move"><UpdatedView time={Date.parse(data.radar_as_of)}/></SectionHead>
   {moves.length?<MoveRows rows={moves.slice(0,5)}/>:<p className="cs-muted">No moves saved.</p>}
   {moves.length>5&&<div className="cs-sheetrows"><SheetRow title="All recent moves" meta={moves.length}><MoveRows rows={moves}/></SheetRow></div>}
  </Card>
  <Card><SectionHead title="Ownership trends" detail="Change today · last five FP"/><Trending t={trending}/></Card>
 </>
}
