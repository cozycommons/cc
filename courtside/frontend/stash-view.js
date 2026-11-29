// stash-board-v1 (docs/stash.md): injured or away players on rival rosters, free agency or waivers, from the newest
// daily freeze. Unproven, display only: nothing here authorizes an add, drop or trade. Each row draws H (expected
// points back through season end) as a bar against C (a bench spot at the replacement level) as a mark.
const pct=p=>Number.isFinite(p)?`${Math.round(p*100)}%`:'—'
const LANES=[['stash_now','On the wire','free agents and waivers · ESPN return dates'],['drop_watch','A rival may drop','watch for him to hit the wire']]
const md=d=>new Date(`${d.slice(0,10)}T12:00:00Z`).toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'})
// The bar is drawn on the same basis as the number (round 1: Curry's bar used the return curve while his -360 came
// from ESPN's date): held points = edge + C, the bench-spot cost. A row with no edge stays unknown.
const sign=n=>`${n>0?'+':''}${Math.round(n)}`
const held=r=>Number.isFinite(r.edge)&&Number.isFinite(r.C)?r.edge+r.C:null
export function stashView(board){
 if(!board?.lanes)return null
 const all=Object.values(board.lanes).flat()
 const scale=Math.max(1,...all.map(r=>Math.max(held(r)||0,r.C||0)))
 const lanes=LANES.map(([key,title,detail])=>({key,title,detail,rows:(board.lanes[key]||[]).map(r=>({
  key:`${key}-${r.id}`,name:r.name,where:r.team_name||r.where,kind:r.kind,
  h:(held(r)||0)/scale,c:(r.C||0)/scale,basis:r.edge_basis==='curve'?'return curve':r.edge_basis?'ESPN date':null,edge:Number.isFinite(r.edge)?`${r.edge>0?'+':''}${Math.round(r.edge)}`:'—',
  clears:!!r.clears_cost,
  back:r.p_back?`${pct(r.p_back['14'])} back in 2 wk · ${pct(r.p_back['30'])} in 30d`:'no return curve',
  reported:r.reported_return?`back ${md(r.reported_return)}${r.reported_by==='news-watch'?' (news)':''}`:null,
  noCurve:held(r)==null,
  perGame:Number.isFinite(r.value_per_game)?`~${Math.round(r.value_per_game)}/g once back`:null,
  ir:r.ir_path&&Number.isFinite(r.ir_path.edge_now)?{now:sign(r.ir_path.edge_now),wait:Number.isFinite(r.ir_path.edge_when_open)?sign(r.ir_path.edge_when_open):null,
   opens:md(r.ir_path.opens),clears:Math.max(r.ir_path.edge_now,r.ir_path.edge_when_open??-Infinity)>0}:null,
  market:r.market&&r.market!==r.where?r.market:null,value:Number.isFinite(r.value_after)?`${r.value_after.toFixed(1)}/g ${r.value_basis||''}`.trim():null}))}))
 return {day:board.day,lanes,watches:(board.watches||[]).map(w=>`${w.name} (${w.team_name||'?'}): ${w.status}`),
  // Rows the newest Radar shows added since the day's freeze (stash_board.current); off the wire lanes above.
  leftWire:(board.left_wire||[]).map(r=>`${r.name} → ${r.team_name||'another team'}`)}
}
