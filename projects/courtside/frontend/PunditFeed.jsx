import React from 'react'
import {Card,SectionHead,Blocked,Loading} from './ui'
import {SheetRow} from './ui/Sheet'
import {FRAGILE} from './moves-view.js'
import {platform,safeUrl,takeLines,feedSummary} from './pundit-feed-view.js'
const when=iso=>iso?new Date(iso).toLocaleString([],{weekday:'short',hour:'numeric',minute:'2-digit'}):'—'
const STATUS={pending:'not read yet',failed:'extraction failed','no basketball take':'No basketball take extracted'}
const Fragile=({take})=>take?.fragile>=FRAGILE?<span className="cs-chip cs-tone--danger" title="Fraud watch · unproven">Fragile</span>:null
function Item({item}){
 const url=safeUrl(item.url), lines=takeLines(item.takes), title=item.title||'Open video'
 return <li className="cs-pundit-item">
  <div className="cs-pundit-title">{url?<a href={url} target="_blank" rel="noopener noreferrer">{title}</a>:<span>{title}</span>}{item.listed===false&&<small className="cs-muted">Scored only</small>}</div>
  <small className="cs-muted">{item.creator} · {platform(item.url)} · {when(item.published_at)}</small>
  {STATUS[item.status]&&<small className="cs-muted">{STATUS[item.status]}</small>}
  {item.takeaways?.length>0&&<ul className="cs-pundit-points">{item.takeaways.map(t=><li key={t}>{t}</li>)}</ul>}
  {lines.length>0&&<ul className="cs-pundit-takes">{lines.map(t=><li key={t.key}>
   <b>{t.player}</b> · {t.stance} <Fragile take={t}/>{t.where&&<span className={`cs-chip cs-tone--${t.where==='ours'?'success':t.where==='opponent'?'danger':'muted'}`}>{t.where}</span>}
   {t.reason&&<small className="cs-muted"> {t.reason}</small>}
  </li>)}</ul>}
 </li>
}
// Every pulled video, linked, behind one row: the Pundit read above is the synthesis (pundit-feed-v1 keeps the pull visible).
export default function PunditFeed({data,error}){const s=feedSummary(data)
 return <Card><SectionHead title="Videos" detail={data?`newest saved ${when(s.last)}`:null}/>
  {!data&&!error?<Loading/>:error||data?.error?<Blocked reason={error||data.error}/>:!s.count?<span className="cs-muted">No basketball video in 4 days</span>:
   <div className="cs-sheetrows"><SheetRow title="All videos and takes" detail={`${s.takes} takes${s.other?` · ${s.other} other-sport skipped`:''}`} meta={s.count}><ul className="cs-pundit-feed">{data.items.map(i=><Item key={i.key} item={i}/>)}</ul></SheetRow></div>}
 </Card>}
