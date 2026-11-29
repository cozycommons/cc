import React, {useState} from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {Card,SectionHead,Loading,Blocked,PlayerChip} from './ui'
import {DivergingBar} from './LeagueStandings'
import PunditFeed from './PunditFeed'
import {safeUrl,punditRead,minutesNote,loopRows,SIDE} from './pundit-feed-view.js'
import {FRAGILE} from './moves-view.js'
const DAYS=4

const VIDEO='https://www.tiktok.com/@small_guy_32/video/7694816435180162334'
const MONSTER='https://basketballmonster.com/playerrankings.aspx'
const HASHTAG='https://hashtagbasketball.com/fantasy-basketball-points-league-rankings'
const RESOURCES=[
 ['Josh Lloyd','Locked On Fantasy Basketball','https://www.youtube.com/@LockedOnFantasyBasketball'],
 ['Dan Besbris','Old Man Squad · likely match','https://www.youtube.com/@OldManSquad'],
 ['Basketball Monster','Player rankings',MONSTER],
 ['Hashtag Basketball','Points-league rankings',HASHTAG]
]
const time=value=>value?new Date(value).toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'Never'
const signed=value=>`${value>0?'+':''}${value.toFixed(1)}`
const scoreMap=rows=>new Map((rows||[]).filter(r=>r.group==='creator').map(r=>[r.key,r.pool_relative_effect]))
const SourceLink=({href,children})=>href?<a href={href} target="_blank" rel="noopener noreferrer">{children}</a>:<span>{children}</span>

function ScoreBar({effect,max}) {
 const value=effect?.mean
 return <div className="cs-source-score" title={effect?.n?`${effect.players} players${effect.low==null?'':` · interval ${signed(effect.low)} to ${signed(effect.high)}`}`:undefined}>
  {Number.isFinite(value)?<>
   <DivergingBar max={max} left={Math.max(0,-value)} right={Math.max(0,value)}/>
   <b className={value<0?'cs-down':value>0?'cs-up':undefined}>{signed(value)}</b>
  </>:<small className="cs-muted">Unscored</small>}
 </div>
}

// One row per creator (Small Guy's TikTok and YouTube are one viewpoint), scored on 7 days vs the pool.
function Sources({data,error,coverage}) {
 const seven=scoreMap(data?.scorecard?.['7'])
 const max=Math.max(1,...[...seven.values()].map(score=>Math.abs(score?.mean??0)))
 const creators=[...(coverage||data?.coverage||[]).reduce((m,s)=>{const c=m.get(s.creator)||{creator:s.creator,url:safeUrl(s.url),listed:s.listed,items:0,failed:0}
  c.items+=s.items_4d||0;c.failed+=(s.consecutive_misses||0)+(s.extraction_failures||0);return m.set(s.creator,c)},new Map()).values()]
  .sort((a,b)=>(seven.get(b.creator)?.mean??-99)-(seven.get(a.creator)?.mean??-99))
 return <Card><SectionHead title="Who to trust" detail="7-day calls vs the pool, FP/g"/>
  {!creators.length&&!error?<Loading/>:!creators.length?<Blocked reason={error}/>:
   <ul className="cs-trust-list">{creators.map(c=><li key={c.creator}>
    <span><SourceLink href={c.url}>{c.creator}</SourceLink>{!c.listed&&<small className="cs-muted"> scored only</small>}</span>
    <ScoreBar effect={seven.get(c.creator)} max={max}/>
    <small className={c.failed?'cs-down':'cs-muted'}>{c.failed?`${c.failed} failed`:`${c.items} items`}</small>
   </li>)}</ul>}
 </Card>
}

const TONE={Add:'up',Stream:'up',Hold:'keep',Sell:'down',Drop:'down',Split:'split'}
const StanceBar=({p,max})=><span className="cs-stance-bar" aria-label={`${p.up} add, ${p.keep} hold, ${p.down} sell`}>
 {['up','keep','down'].map(side=>p[side]>0&&<i key={side} data-side={side} style={{width:`${p[side]/max*100}%`}}/>)}</span>

function ReadRow({p,max,value}) {
 const fragile=p.fragile>=FRAGILE
 return <li><details className="cs-read-row"><summary>
  <PlayerChip player={{id:p.id,name:p.name}} detail={[Number.isFinite(value)&&`value ${value.toFixed(1)}/g`,minutesNote(p.minutes),fragile&&'fragile'].filter(Boolean).join(' · ')||null}/>
  <StanceBar p={p} max={max}/>
  <b className={`cs-read-verdict cs-read--${TONE[p.verdict]}`}>{p.verdict}</b>
  <small className="cs-muted">{p.creators}</small>
 </summary>
  {p.minutes?.line&&<p className="cs-muted cs-read-minutes"><small>{p.minutes.line} · learned from past calls, shadow only</small></p>}
  <ul className="cs-read-calls">{p.calls.map(c=><li key={c.creator}>
   <span><b>{c.creator}</b> <span className={`cs-read--${SIDE(c.stance)}`}>{c.stance}</span>{!c.listed&&<small className="cs-muted"> · scored only</small>}{c.url&&<> <a href={c.url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${c.creator} video`}>↗</a></>}</span>
   {c.reason&&<small className="cs-muted">{c.reason}</small>}
  </li>)}</ul>
 </details></li>
}

const TOP=5
function ReadSection({section,max,values}) {
 const rows=section.players,row=p=><ReadRow key={p.id??p.name} p={p} max={max} value={values.get(p.id)}/>
 const body=<><ul className="cs-read-list">{rows.slice(0,TOP).map(row)}</ul>
  {rows.length>TOP&&<details className="cs-read-more"><summary>{rows.length-TOP} more</summary><ul className="cs-read-list">{rows.slice(TOP).map(row)}</ul></details>}</>
 return section.key==='elsewhere'
  ?<details className="cs-read-more"><summary>Other teams' players · {rows.length}</summary>{body}</details>
  :<section className="cs-read-section"><h3>{section.label}</h3>{body}</section>
}

// pundit-read-v1: the synthesis first. Each player once, every creator once, counted by side; tap for who said what.
export function PunditRead({data,error}) {
 const read=punditRead(data)
 const values=new Map((data?.rankings?.groups||[]).flatMap(g=>g.players).filter(p=>Number.isFinite(p.corrected)).map(p=>[p.id,p.corrected]))
 return <Card><SectionHead title="Pundit read" detail={data?`${read.creators} creators · ${read.videos} videos · ${DAYS} days`:null}/>
  {!data&&!error?<Loading/>:error||data?.error?<Blocked reason={error||data.error}/>:!read.sections.length?<p className="cs-muted">No player takes in {DAYS} days.</p>:<>
   <div className="cs-scoring-legend cs-read-legend"><span data-key="positive">Add</span><span data-key="neutral">Hold</span><span data-key="negative">Sell</span><small className="cs-muted">bar = creators</small></div>
   {read.sections.map(s=><ReadSection key={s.key} section={s} max={read.max} values={values}/>)}
  </>}
 </Card>
}

function Rankings({data}) {
 const [selected,setSelected]=useState(0)
 const group=data?.groups[selected]
 return <Card><SectionHead title="Rankings" detail="Unproven · display only"/>
  <p className="cs-muted cs-source-caption">Monster ranks season-to-date categories. ESPN shows overall rank. Courtside shows corrected FP/game.</p>
  {group&&<><div className="cs-ranking-controls"><select aria-label="Rankings players" value={selected} onChange={e=>setSelected(Number(e.target.value))}>{data.groups.map((g,i)=><option key={g.label} value={i}>{g.label}</option>)}</select>
   <small className="cs-muted">{data.as_of?`Monster ${time(data.as_of)}`:'Awaiting Monster ranks'}{data.failed?' · refresh missed':''}</small></div>
   <table className="cs-standings cs-ranking-table"><thead><tr><th scope="col">Player</th><th scope="col">Monster</th><th scope="col">ESPN</th><th scope="col">FP/g</th></tr></thead>
    <tbody>{group.players.map(p=><tr key={p.id}><th scope="row">{p.name}</th><td>{p.monster??'—'}</td><td>{p.espn??'—'}</td><td>{p.corrected?.toFixed(1)??'—'}</td></tr>)}</tbody>
   </table>
  </>}
 </Card>
}

// A 95% range around zero: the line is the interval, the dot the mean; green only when the whole range is above 0.
function GainRange({gain,unit}) {
 const span=Math.max(.5,Math.abs(gain.low),Math.abs(gain.high)),x=v=>60+v/span*55
 const tone=gain.low>0?'cs-up':gain.high<0?'cs-down':'cs-muted'
 return <span className="cs-loop-gain" title={`gain ${signed(gain.mean)} ${unit}, 95% ${signed(gain.low)} to ${signed(gain.high)}`}>
  <svg viewBox="0 0 120 12" width="120" height="12" aria-hidden="true"><line x1="60" x2="60" y1="0" y2="12" className="cs-loop-zero"/>
   <line x1={x(gain.low)} x2={x(gain.high)} y1="6" y2="6" className={`cs-loop-ci ${tone}`}/><circle cx={x(gain.mean)} cy="6" r="3" className={`cs-loop-dot ${tone}`}/></svg>
  <small className={tone}>{signed(gain.mean)} {unit}</small>
 </span>
}

// signal-gate-v1 (owner 2026-11-22): what LLMs extract, whether outcomes say it helps, and whether it is in the model.
function LearningLoop({loop}) {
 const rows=loopRows(loop),review=loop?.review
 if(!rows.length)return null
 return <Card><SectionHead title="Learning loop" detail="LLMs read · outcomes decide"/>
  <ul className="cs-loop-list">{rows.map(r=><li key={r.name}>
   <div className="cs-loop-head"><b>{r.label}</b><span className={`cs-loop-state cs-read--${r.tone}`}>{r.state}</span></div>
   <small className="cs-muted">{r.target}</small>
   {r.progress!=null&&<div className="cs-loop-gate">
    <span className="cs-loop-meter" role="meter" aria-valuenow={Math.round(r.progress*100)} aria-valuemin={0} aria-valuemax={100}
     aria-label={`${r.label} evidence`}><i style={{width:`${r.progress*100}%`}}/></span>
    <small className="cs-muted">{r.parts.map(p=>`${p.have}/${p.need} ${p.key}`).join(' · ')}</small>
   </div>}
   {r.gain&&<GainRange gain={r.gain} unit={r.unit}/>}
   {r.tripwire&&<small className="cs-muted">Tripwire: {r.tripwire.rows}/{r.tripwire.need} rows{r.tripwire.mean!=null?`, mean ${signed(r.tripwire.mean)} ${r.unit}`:''}</small>}
  </li>)}</ul>
  <details className="cs-read-more"><summary>Weekly miss review{review?` · ${review.week}`:''}</summary>
   {!review?<p className="cs-muted"><small>First review runs Monday morning once graded calls exist.</small></p>:<>
    {review.summary&&<p><small>{review.summary}</small></p>}
    <ul className="cs-loop-review">{review.hypotheses.map(h=><li key={h.name}>
     <b>{h.name}</b> <small className="cs-muted">{h.kind.replace('_',' ')} · {h.direction} minutes</small>
     <small>{h.what}</small><small className="cs-muted">Test: {h.grade}</small>
     {h.cited?.length>0&&<small className="cs-muted">Seen in: {h.cited.map(c=>`${c.player} (${c.creator}, ${signed(c.signed_minutes)} min)`).join('; ')}</small>}
    </li>)}</ul>
    <p className="cs-muted"><small>Proposals only: each becomes a weight only after its own test passes.</small></p>
   </>}
  </details>
 </Card>
}

function Resources(){
 return <Card><SectionHead title="Small Guy’s resources"/>
  <ul className="cs-resource-list">{RESOURCES.map(([name,detail,href])=><li key={name}><SourceLink href={href}>
   <b>{name}</b><small>{detail}</small><span aria-hidden="true">↗</span>
  </SourceLink></li>)}</ul>
  <p className="cs-muted cs-source-caption"><SourceLink href={VIDEO}>Impostor warning</SourceLink> · @small_guy_32 is his only account. He sells nothing.</p>
 </Card>
}

export default function PunditsPage(){
 const sources=useAnalyticsFeed('/api/pundits'), feed=useAnalyticsFeed('/api/pundit-feed')
 return <>
  <PunditRead {...feed}/>
  <LearningLoop loop={feed.data?.loop}/>
  <Sources {...sources} coverage={feed.data?.sources}/>
  <Rankings data={feed.data?.rankings}/>
  <PunditFeed {...feed}/>
  <Resources/>
 </>
}
