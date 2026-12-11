import React from 'react'
import {readChip,marks,scale,why} from './value-read-view.js'

const LABELS={market:'Market',ours:'Ours',neutral:'Ours without shooting luck',season:'Season',last:'Last five'}
// One axis: the gap from ours (dot) to market (tick) is the bar; the hollow ring is ours without shooting luck.
export function ValuePlot({row,axis}){if(!axis)return null;const x=axis.x,m=Object.fromEntries(marks(row).map(k=>[k.kind,k.value]))
 return <svg className="cs-value-plot" viewBox="0 0 100 16" preserveAspectRatio="none" role="img" aria-label={marks(row).map(k=>`${LABELS[k.kind]} ${k.value.toFixed(1)}`).join(', ')}>
  <line x1="0" x2="100" y1="8" y2="8" className="cs-value-track" vectorEffect="non-scaling-stroke"/>
  <line x1={x(m.ours)} x2={x(m.market)} y1="8" y2="8" className={`cs-value-gap cs-value-gap--${row.over>0?'high':'low'}`} vectorEffect="non-scaling-stroke"/>
  {Number.isFinite(m.season)&&<line x1={x(m.season)} x2={x(m.season)} y1="3" y2="13" className="cs-value-season" vectorEffect="non-scaling-stroke"/>}
  <line x1={x(m.market)} x2={x(m.market)} y1="1" y2="15" className="cs-value-market" vectorEffect="non-scaling-stroke"/>
  {Number.isFinite(m.neutral)&&<circle cx={x(m.neutral)} cy="8" r="3.2" className="cs-value-neutral" vectorEffect="non-scaling-stroke"/>}
  <circle cx={x(m.ours)} cy="8" r="2.6" className="cs-value-ours"/>
 </svg>}
export const ValueChip=({row})=>{const c=readChip(row);return <span className={`cs-chip cs-tone--${c.tone}`}>{c.label}</span>}
export const ValueLegend=()=><small className="cs-muted cs-block">● ours · ○ without shooting luck · | market · ╎ season · unproven, display only</small>
// The player sheet's section: one row, its own axis and the numbers behind it.
export function ValueReadSection({row,par}){if(!row)return null
 return <section className="cs-value-read" aria-label="Value read"><h3>Value read<small><ValueChip row={row}/></small></h3><ValuePlot row={row} axis={scale([row])}/><ValueLegend/>{why(row,par).map(l=><small key={l} className="cs-muted cs-block">{l}</small>)}</section>}
