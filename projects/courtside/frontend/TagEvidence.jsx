import React from 'react'
// A tag's evidence as a picture (tag-view.js): per row the recent bar against a baseline tick on a fixed
// scale, numbers recent · baseline; Bench risk adds the team's games (filled = blowout) and his blowout
// 4th quarters (filled = sat). No sentences: the shapes are the why. Display only, unproven.
export function TagEvidence({tag}){const e=tag?.evidence;if(!e)return null
 return <span className={`cs-tagev cs-tagev--${e.key}`} aria-label={`${tag.text} evidence`}>
  {e.context&&<small>{e.context}</small>}
  {e.rows.map(r=><span key={r.key} className="cs-tagev-row"><small>{r.label}</small><span className="cs-tagev-track"><i className={`cs-tagev-bar${r.down?' cs-tagev-bar--down':''}`} style={{width:`${r.recent}%`}}/>{r.baseline!=null&&<i className="cs-tagev-base" style={{left:`${r.baseline}%`}}/>}</span><small className="cs-tagev-num">{r.text}</small></span>)}
  {e.team&&<span className="cs-tagev-row"><small>Team</small><span className="cs-tagev-dots" title={`${e.team.filter(Boolean).length} of ${e.team.length} games 20+ blowouts`}>{e.team.map((b,i)=><i key={i} className={`cs-dot${b?' cs-dot--used':''}`}/>)}</span><small className="cs-tagev-num">{e.team.filter(Boolean).length}/{e.team.length}</small></span>}
  {e.sat&&<span className="cs-tagev-row"><small>Sat Q4</small><span className="cs-tagev-dots">{e.sat.map((g,i)=><i key={i} className={`cs-dot${g.benched?' cs-dot--neg':''}`} title={g.title}/>)}</span><small className="cs-tagev-num">{e.sat.filter(g=>g.benched).length}/{e.sat.length}</small></span>}
 </span>}
// The news tag (tag-view.js newsTag): chip, then its source outlets as links. Display only, unproven.
export function AbsenceTag({tag}){if(!tag)return null
 return <span className="cs-news"><span className={`cs-chip cs-tag cs-tone--${tag.tone}`} title={tag.title}>{tag.text}</span>{tag.severity&&<span className="cs-muted"> · {tag.severity}</span>}</span>}
export function NewsTag({tag}){if(!tag)return null
 return <span className="cs-news"><span className={`cs-chip cs-tag cs-tone--${tag.tone}`} title={tag.title}>{tag.text}</span>{tag.links.map((l,i)=><React.Fragment key={l.url}>{i?', ':' · '}<a href={l.url} target="_blank" rel="noopener noreferrer" title={l.published||undefined}>{l.name}</a></React.Fragment>)}</span>}
// limbo-events-v1 tag (tag-view.js limboTag): one chip, the other events in its title. Display only.
export function LimboTag({tag}){if(!tag)return null
 return <span className="cs-news"><span className={`cs-chip cs-tag cs-tone--${tag.tone}`} title={tag.title}>{tag.text}</span></span>}
