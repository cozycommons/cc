// Odds changes are percentage points; contributions are expected fantasy points.
export const swingLabel=kind=>({news:'Availability',move:'Move',scoring:'Scoring',clock:'Clock / projection',lineup_or_availability:'Lineup or availability'})[kind]||'Unclassified'
export const signed=value=>`${value>0?'+':''}${Math.round(value*10)/10}`
export function annotationSwings(swings=[]){
 return [...swings].filter(s=>['news','move'].includes(s.primary)&&Math.abs(s.chance_delta_pp)>=10).sort((a,b)=>Math.abs(b.chance_delta_pp)-Math.abs(a.chance_delta_pp)||a.captured_at.localeCompare(b.captured_at)).slice(0,4)
}
export function seasonHighlights(swings=[]){
 return {biggest:[...swings].sort((a,b)=>Math.abs(b.chance_delta_pp)-Math.abs(a.chance_delta_pp)).slice(0,10),
 decisions:swings.filter(s=>Number.isFinite(s.decision_value?.chance_delta_pp)).sort((a,b)=>Math.abs(b.decision_value.chance_delta_pp)-Math.abs(a.decision_value.chance_delta_pp)).slice(0,10)}
}
export function swingSummary(swing){
 if(!['news','move'].includes(swing.primary))return swingLabel(swing.primary)
 const groups=new Map()
 for(const cause of swing.causes||[]){
  if(cause.kind!==swing.primary||!cause.name)continue
  const name=cause.name.trim().replace(/\s+(Jr\.?|Sr\.?|II|III|IV)$/i,'').split(/\s+/).at(-1)
  const change=cause.change||''
  const action=cause.kind==='news'?(cause.status_after||'availability changed'):
   /entered forecast|add/i.test(change)?'added':/left forecast|drop/i.test(change)?'dropped':/mov|lineup/i.test(change)?'moved':'changed'
  if(!groups.has(action))groups.set(action,new Set())
  groups.get(action).add(name)
 }
 return groups.size?[...groups].map(([action,names])=>`${[...names].join(', ')} ${action}`).join(' · '):swingLabel(swing.primary)
}
