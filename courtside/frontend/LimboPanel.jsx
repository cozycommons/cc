import React from 'react'
import {limboView} from './limbo-view.js'
const MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
const md=d=>{const [m,day]=d.slice(-5).split('-');return `${MONTHS[+m-1]} ${+day}`}
// limbo-v1.1: both curves per checkpoint as a 95% band with a tick at the point, the verdict text, and the
// real cases with their similarity weights; limbo-sensitivity-v1's kernel check and the trait-by-trait case table.
// The bars lead; the verdict prose, kernel check and rubric note wait behind one Why row.
// lead (the Plan tab, owner 2026-11-15 "so much words"): one curve, the verdict's, as "chance he's back"; the
// other curves and the model names move behind the Why row.
function Bars({rows,named}){
 return <ul className="cs-plan-pile">{rows.flatMap(r=>r.bars.map((b,i)=><li key={`${r.key}-${b.curve}`}>
   <small>{i===0?`${named?'back by ':''}${r.name}`:''}</small>
   <span className="cs-plan-bar" aria-label={`${b.curve}: P(back by ${r.name}) ${b.pct}, band ${b.range}`}>
    {b.lo!=null&&<i className={`cs-limbo-band cs-limbo-band--${b.curve}`} style={{left:`${b.lo*100}%`,width:`${Math.max(b.hi-b.lo,0.01)*100}%`}}/>}
    <i className={`cs-limbo-tick cs-limbo-tick--${b.curve}`} style={{left:`${b.p*100}%`}}/></span>
   <b>{b.pct}</b></li>))}</ul>}
export default function LimboPanel({limbo,compact,lead}){const v=limboView(limbo)
 if(!v)return null
 if(lead){const first=v.curves[0]?.key,only=v.rows.map(r=>({...r,bars:r.bars.filter(b=>b.curve===first)}))
  return <section className="cs-limbo" aria-label={`Limbo: ${v.name}`}>
   <p className="cs-plan-note"><b>{v.name}</b> · {v.lead} <span className={`cs-chip cs-tone--${v.tone}`}>{v.verdict}</span></p>
   <small className="cs-muted cs-block">Chance he's back by · shaded = likely range</small>
   <Bars rows={only}/>
   {v.benchLead?.conservative&&<small className="cs-block">If he has to leave IR: {v.benchLead.conservative==='hold'?'keep holding':v.benchLead.conservativeDate&&v.benchLead.conservativeDate.slice(0,10)<=new Date().toISOString().slice(0,10)?'move on now':`move on around ${md(v.benchLead.conservative)}`}</small>}
   <details className="cs-limbo-why"><summary><small className="cs-muted">All three models</small><span className="cs-sheetrow-chev" aria-hidden="true">›</span></summary>
    <small className="cs-muted cs-block">{v.curves.map(s=><span key={s.key}><i className={`cs-limbo-key cs-limbo-key--${s.key}`}/>{s.label} </span>)}</small>
    <Bars rows={v.rows} named/>
    <details className="cs-limbo-why"><summary><small className="cs-muted">Model details</small><span className="cs-sheetrow-chev" aria-hidden="true">›</span></summary>
     {v.text&&<p className="cs-plan-note">{v.text}</p>}
     <small className="cs-muted cs-block" title={[v.sensitivity,v.n].filter(Boolean).join(' · ')}>{v.version} · unproven</small>
    </details>
   </details>
  </section>}
 return <section className="cs-limbo" aria-label={`Limbo: ${v.name}`}>
  <p className="cs-plan-note"><b>{v.name}</b> · {v.lead} <span className={`cs-chip cs-tone--${v.tone}`}>{v.verdict}</span></p>
  <small className="cs-muted cs-block">{v.curves.map(s=><span key={s.key}><i className={`cs-limbo-key cs-limbo-key--${s.key}`}/>{s.label} </span>)}· P(back) from today, bar = 95% band</small>
  <ul className="cs-plan-pile">{v.rows.flatMap(r=>r.bars.map((b,i)=><li key={`${r.key}-${b.curve}`}>
   <small>{i===0?`back by ${r.name}`:''}</small>
   <span className="cs-plan-bar" aria-label={`${b.curve}: P(back by ${r.name}) ${b.pct}, band ${b.range}`}>
    {b.lo!=null&&<i className={`cs-limbo-band cs-limbo-band--${b.curve}`} style={{left:`${b.lo*100}%`,width:`${Math.max(b.hi-b.lo,0.01)*100}%`}}/>}
    <i className={`cs-limbo-tick cs-limbo-tick--${b.curve}`} style={{left:`${b.p*100}%`}}/></span>
   <b>{b.pct}</b></li>))}</ul>
  {(v.text||v.sensitivity||v.llm)&&<details className="cs-limbo-why"><summary><small className="cs-muted">Why: the verdict, kernel check and rubric</small></summary>
   {v.text&&<p className="cs-plan-note">{v.text}</p>}
   {v.sensitivity&&<p className="cs-plan-note"><small className="cs-muted">{v.sensitivity}</small></p>}
   {v.llm&&<p className="cs-plan-note"><small className="cs-muted">LLM rubric weights: display only, the hand kernel is the verdict · {v.llm.agreement}{v.llm.unstable&&<b> · unstable between runs</b>}</small></p>}
  </details>}
  {v.comparison&&<details className="cs-limbo-compare"><summary><small>Compare all {v.comparison.rows.length} cases trait by trait</small></summary>
   <small className="cs-muted cs-block">{v.name}: {v.comparison.live} · ✓ match, else the case's value × its factor</small>
   <div className="cs-table-wrap"><table className="cs-table"><thead><tr><th>Case</th><th>Weight</th>{v.comparison.llm&&<th>LLM</th>}{v.comparison.heads.map(h=><th key={h}>{h}</th>)}<th>Outcome</th></tr></thead>
    <tbody>{v.comparison.rows.map(r=><tr key={r.key}><td>{r.name}</td>
     <td><span className="cs-limbo-weight"><i style={{width:`${r.width*100}%`}}/></span>{r.weight}</td>
     {v.comparison.llm&&<td>{r.rubric?<details><summary><span className="cs-limbo-weight cs-limbo-weight--llm"><i style={{width:`${r.llmWidth*100}%`}}/></span>{r.llmWeight}</summary>
      <small className="cs-block">{r.rubric.scores.map(s=>`${s.label} ${s.score}`).join(' · ')}</small><small className="cs-block cs-muted">{r.rubric.rationale}</small></details>:'—'}</td>}
     {r.cells.map(c=><td key={c.key} className={c.match?'cs-limbo-match':'cs-limbo-cut'} style={c.match?undefined:{'--cut':`${Math.round(c.cut*100)}%`}}>{c.text}</td>)}
     <td title={r.moved}><span className={`cs-tone--${r.tone}`}>{r.outcome}</span></td></tr>)}</tbody></table></div>
   {v.comparison.excluded.length>0&&<small className="cs-muted cs-block">Outside the curve: {v.comparison.excluded.map(x=>x.text).join(' · ')}</small>}
  </details>}
  {!compact&&!v.comparison&&v.cases.length>0&&<ul className="cs-plan-note">{v.cases.map(c=><li key={c.key}>{c.weight&&<small className="cs-muted">w {c.weight} · </small>}<b>{c.text}</b>{c.initiator&&<small className="cs-muted"> ({c.initiator})</small>}: <span className={`cs-tone--${c.tone}`}>{c.outcome}</span> · {c.moved}</li>)}</ul>}
  <small className="cs-muted">{v.version} · {v.n} · unproven, display only</small>
 </section>}
