import React from 'react'
import {Freshness} from './ui'
import {sentimentText} from './pundit-view.js'
export default function Evidence({player,notes}){const note=notes?.[String(player.id)];return <details><summary>Evidence</summary><div className="cs-reveal"><b>App rule</b><span>{player.evidence||'Role evidence unverified'}</span>{player.injury_opening?.length>0&&<span>Role depends on {player.injury_opening.join(', ')} out</span>}<span>{player.market_evidence}</span>{note?.evidence?.map((e,i)=><div key={i}><b>{['youtube','tiktok'].includes(e.source_type)?'Creator opinion':'Reported fact'} · {e.published}</b><a href={e.url} target="_blank" rel="noreferrer">{e.title}</a><span>{e.quote_or_paraphrase}</span></div>)}{note&&<Freshness value={note.researched_at} stale={note.stale} maxAge={604800000}/>}</div></details>}

export function PartnerSentiment({sentiment}){
 if(!sentiment)return null
 const {hype,sell,net,window_days:days,weighted_hype:positive,weighted_sell:negative}=sentiment
 const unlisted=[...hype,...sell].filter(c=>c.unlisted).length
 const width=48/Math.max(1,positive,negative)
 return <span className="cs-block cs-muted" title={sentimentText(sentiment)}>
  <svg width="54" height="10" viewBox="0 0 108 16" aria-hidden="true">
   <rect x={54-width*negative} y="5" width={width*negative} height="6" fill="var(--cs-danger)"/>
   <rect x="54" y="5" width={width*positive} height="6" fill="var(--cs-bar-scored)"/>
   <path d="M54 2v12" stroke="currentColor"/>
  </svg>{' '}
  <small>{net>0?'Partner may price higher':net<0?'Partner may price lower':'Mixed creator sentiment'} ·{' '}
   {hype.length} hyped / {sell.length} sold · {days}d{unlisted?` · ${unlisted} unlisted`:''} · unproven
  </small>
 </span>
}
