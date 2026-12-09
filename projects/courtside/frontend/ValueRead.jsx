import React,{useState} from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {Card,SectionHead,PlayerChip,Blocked,Loading} from './ui'
import {UpdatedView} from './Updated'
import {PlayerButton,PlayerSheetProvider} from './PlayerSheet'
import {GROUPS,valueReadRows,scale,signed} from './value-read-view.js'
import {ValuePlot,ValueChip,ValueLegend} from './ValuePlot'

// League's card: any player, ours, the wire or rivals', biggest gap first, on one shared axis.
export default function ValueRead(){const {data,error}=useAnalyticsFeed('/api/value-read'),[group,setGroup]=useState('ours'),[query,setQuery]=useState(''),[all,setAll]=useState(false)
 const rows=valueReadRows(data,group,query),shown=all?rows:rows.slice(0,12),axis=scale(shown)
 return <PlayerSheetProvider><Card><SectionHead title="Value read" detail="Market vs ours, FP/game">{data?.radar_as_of&&<span className="cs-head-note"><UpdatedView time={Date.parse(data.radar_as_of)}/></span>}</SectionHead>
  <div className="cs-row"><div className="cs-tabs">{GROUPS.map(([key,label])=><button key={key} type="button" aria-pressed={group===key} onClick={()=>{setGroup(key);setAll(false)}}>{label}</button>)}</div><input type="search" aria-label="Find player" placeholder="Find player" value={query} onChange={e=>setQuery(e.target.value)}/></div>
  {!data&&!error?<Loading/>:error||data.status!=='ok'?<Blocked reason={error?'Value read unavailable':data.reason||'Value read unavailable'}/>:!shown.length?<p className="cs-muted">{group==='rivals'&&!query?'Rival values arrive with the next trades capture.':'No match'}</p>:<>
  <ul className="cs-value-list">{shown.map(r=><li key={r.id}><PlayerButton player={r}><PlayerChip player={r} detail={r.owner==='ours'?undefined:r.owner}/></PlayerButton>
   <ValuePlot row={r} axis={axis}/><b title="Market − ours − par, FP/game">{signed(r.over)}</b><ValueChip row={r}/></li>)}</ul><ValueLegend/>
  {rows.length>12&&<button type="button" onClick={()=>setAll(!all)}>{all?'Less':`All ${rows.length}`}</button>}</>}</Card></PlayerSheetProvider>}
