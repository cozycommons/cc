import React,{useState} from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {playerAxes,AXES} from './axes-view.js'
// The seven player axes as one mini bar strip, same order and scale everywhere (axes-view.js). A tap on a
// bar shows its source number beneath; a missing axis draws an empty track. Display only. `labels` false
// drops the per-bar names where one AxesHeader names the columns for a stack of strips (a trade row).
export const AxesHeader=({compact=true})=><span className={`cs-axes cs-axes-header${compact?' cs-axes--compact':''}`} aria-hidden="true"><span className="cs-axes-bars">{AXES.map(a=><small key={a.key} title={a.label}>{a.short}</small>)}</span></span>
export function AxesStrip({axes,compact=false,labels=true}){const [open,setOpen]=useState(null),shown=axes.find(a=>a.key===open)
 return <span className={`cs-axes${compact?' cs-axes--compact':''}`} onClick={e=>e.stopPropagation()}><span className="cs-axes-bars" role="group" aria-label="Player axes">{axes.map(a=><button type="button" key={a.key} className={`cs-axis-bar${a.worse?' cs-axis-bar--worse':''}${a.tone?` cs-axis-bar--${a.tone}`:''}`} aria-pressed={open===a.key} aria-label={`${a.label}: ${a.text}`} title={`${a.label}: ${a.text} · ${a.source}`} onClick={e=>{e.preventDefault();e.stopPropagation();setOpen(open===a.key?null:a.key)}}><i>{a.value!=null&&<b style={{height:`${Math.max(4,a.value*100)}%`}}/>}</i>{labels&&<small>{a.short}</small>}</button>)}</span>
 {shown&&<small className="cs-axes-source" aria-live="polite"><b>{shown.label}</b> {shown.text} · {shown.source}</small>}</span>}
// The strip for one player from the feeds Home already reads (the feed store shares one fetch per route).
export function PlayerAxes({player,compact,lenses,labels}){const radar=useAnalyticsFeed('/api/radar').data,eye=useAnalyticsFeed('/api/eye-test').data,autopilot=useAnalyticsFeed('/api/autopilot').data,simulation=useAnalyticsFeed('/api/simulation').data
 return <AxesStrip compact={compact} labels={labels} axes={playerAxes(player,{radar,eye,autopilot,lenses,simulation})}/>}
