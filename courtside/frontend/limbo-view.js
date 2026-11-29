// limbo-v1.1 (docs/limbo.md): hold or pivot on a player away from his team with no timeline. Unproven,
// display only. Two curves side by side, each P(back) from today with its 95% case-bootstrap band: the
// similar-cases curve (weighted by who started it, age, salary, team and injury) and limbo-v1's pooled curve.
// The verdict text comes from the backend and names any disagreement and the other injury reading.
const pct=p=>Number.isFinite(p)?`${Math.round(p*100)}%`:'—'
const CATEGORY={sitting:'asked out and sitting',away:'away from team',suspension:'suspended'}
const CURVES=[['similar','similar cases'],['pooled','pooled v1'],['llm','LLM rubric weights']]
const POINTS=[['14','14d'],['30','30d'],['60','60d'],['deadline','NBA deadline']]
// limbo-sensitivity-v1: the verdict over 729 kernel weightings (one line), and every curve case against the player,
// trait by trait: a match, or the case's value with its penalty, shaded by how much the penalty cuts.
const TRAITS=[['initiator','initiator'],['age','age'],['salary','salary'],['motivation','team'],['injury','injury'],['era','era']]
const DIMS=[['initiator','initiator'],['leverage','leverage'],['team_incentive','team incentive'],['role','role'],['injury','injury'],['age_stage','age/stage'],['era','era']]
function comparison(c){
 if(!c||!c.rows?.length)return null
 const llm=c.rows.some(r=>Number.isFinite(r.llm_weight))
 return {heads:TRAITS.map(([,h])=>h),llm,
  live:TRAITS.filter(([k])=>k!=='era').map(([k,h])=>`${h} ${c.live?.[k]??'?'}`).join(' · '),
  rows:c.rows.map(r=>({key:r.case,name:r.case,weight:r.weight.toFixed(2),width:r.weight,
   cells:TRAITS.map(([k])=>{const x=r.cells[k]||{};return {key:k,text:x.text??'?',match:x.status==='match',cut:x.status==='match'?0:1-(x.factor??1)}}),
   outcome:r.outcome,moved:r.moved||'',tone:r.days==null?'danger':'muted',
   llmWeight:Number.isFinite(r.llm_weight)?r.llm_weight.toFixed(2):null,llmWidth:r.llm_weight??0,
   rubric:r.llm_scores?{scores:DIMS.map(([k,label])=>({key:k,label,score:r.llm_scores[k]})),rationale:r.llm_rationale||''}:null})),
  excluded:(c.excluded||[]).map(x=>({key:x.case,text:`${x.case}: ${x.why}`}))}
}
const at=(c,k)=>k==='deadline'?c.by_deadline:(c.from_today||{})[k]
function series(c,key,label){
 if(!c)return null
 const rows=POINTS.map(([k,name])=>{const p=at(c,k),band=(c.band||{})[k]||null
  return {key:k,name,p,pct:pct(p),lo:band?band[0]:null,hi:band?band[1]:null,
   range:band?`${pct(band[0])}–${pct(band[1])}`:'no band'}}).filter(r=>Number.isFinite(r.p))
 const b=c.bench
 return {key,label,n:c.n,effectiveN:c.effective_n,rows,
  bench:b?{verdict:b.verdict,range:b.range?b.range.map(x=>x?x.slice(5):'never').join(' to '):null,
   conservative:b.conservative_kind?(b.conservative?b.conservative.slice(5):'hold'):null,conservativeDate:b.conservative||null}:null}
}
export function limboView(l){
 if(!l)return null
 const curves=l.curves||{pooled:l.curve}
 const shown=CURVES.map(([k,label])=>series(curves[k],k,label)).filter(Boolean)
 const lead=shown[0]||null
 const rows=POINTS.map(([k,name])=>({key:k,name,bars:shown.map(s=>({curve:s.key,...(s.rows.find(r=>r.key===k)||{})}))
  .filter(b=>Number.isFinite(b.p))})).filter(r=>r.bars.length)
 const verdict=l.verdict==='unknown'?'unknown: no value or replacement saved':l.slot==='ir'?'hold while in IR':l.verdict
 const alt=l.alternative
 return {key:l.id??l.name,name:l.name,verdict,tone:/pivot/.test(verdict)?'danger':'muted',
  lead:`${CATEGORY[l.category]||l.category} since ${(l.onset||'').slice(5)} · day ${l.days_in_limbo}`,
  curves:shown,rows,text:l.verdict_text||null,disagree:!!l.disagree,
  n:shown.map(s=>`${s.label} n ${s.n??'—'} (effective ${s.effectiveN??'—'})`).join(' · '),
  alternative:alt&&alt.bench?`If the injury is ${alt.injured_at_request==='real'?'real':alt.injured_at_request}: ${alt.bench.verdict}`:null,
  version:l.version||'limbo-v1',
  cases:(l.cases||[]).map(x=>({key:`${x.display}-${x.season}`,
   text:`${x.display} ${x.season-1}-${String(x.season).slice(2)}`,
   weight:Number.isFinite(x.weight)?x.weight.toFixed(2):null,initiator:x.initiator||null,
   outcome:x.mode==='playing'?'played while asking':x.days!=null?`back in ${x.days}d (${x.team_games_missed} games)`:`not back that season (${x.team_games_missed} games)`,
   tone:x.mode!=='playing'&&x.days==null?'danger':'muted',moved:x.moved})),
  benchLead:lead&&lead.bench?lead.bench:null,
  sensitivity:l.sensitivity?.line?`Kernel check: ${l.sensitivity.line}`:null,
  llm:curves.llm?{unstable:!!curves.llm.unstable,
   agreement:`runs ρ ${curves.llm.agreement?.spearman??'—'}, named vs anonymized ρ ${curves.llm.named_vs_anon?.spearman??'—'}`}:null,
  comparison:comparison(l.comparison)}
}
