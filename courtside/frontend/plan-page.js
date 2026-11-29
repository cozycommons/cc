import {swapId,swapSkip} from './swap-view.js'
// The Plan tab (backend next_week.page, docs/next-week.md#plan-tab): next week's starts day by day, the moves
// that change them and the roster against the best free agents on rest-of-season value. Display only.
const finite=Number.isFinite
export const weekday=date=>new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US',{weekday:'short',timeZone:'UTC'})
// Per day: our starts, the plan's extra starts (planned minus baseline) and the empty rest, out of the starter slots.
export function todayPlanComparison(data,radar){
 const date=data?.this_week?.from,planAt=data?.as_of,homeAt=radar?.add_plan?.as_of??radar?.as_of
 if(!date||!homeAt)return null
 const home=(radar.add_plan?.plan?.steps||[]).find(s=>s.effective_date===date)
 const plan=(data.this_week.steps||[]).find(s=>s.date===date)
 if(['add','drop'].every(side=>swapId(home,side)===swapId(plan,side)))return null
 return {home,homeAt,sameCapture:Date.parse(homeAt)===Date.parse(planAt)}
}
export function weekGrid(data){
 const reviewed=(data?.plan?.steps||[]).some(s=>swapSkip(s))
 const planned=new Map((reviewed?[]:data?.plan?.planned||[]).map(d=>[d.date,d.starts]))
 return (data?.grid||[]).map(d=>{const extra=Math.max(0,(planned.get(d.date)??d.starts)-d.starts)
  return {date:d.date,day:weekday(d.date),ours:d.starts,plan:extra,empty:Math.max(0,d.slots-d.starts-extra),slots:d.slots,starting:d.starting,window:d.slots-d.starts-extra>=6}})
}
export function weekTotals(grid){
 const sum=k=>grid.reduce((n,d)=>n+d[k],0)
 return {starts:sum('ours'),plan:sum('plan'),empty:sum('empty'),slots:sum('slots'),windows:grid.filter(d=>d.window).map(d=>`${d.day} ${d.empty}`)}
}
// One move list: the planner's steps in date order, then IR moves (activate, stash), each with what it is worth.
// sanity-v1 (owner 2026-11-14): one verdict per side, its checks on hover. Display only.
const TONE={blocked:'danger',caution:'muted',clean:'success'}
export function sanityChips(s){
 return ['add','drop'].map(k=>s?.sanity?.[k]).filter(Boolean).map(x=>({label:`${x.kind} ${x.verdict}`,tone:TONE[x.verdict]||'muted',title:x.line}))
}
// A next-week waiver step is uncertain (owner 2026-11-14: "is waivers something I can rely on"): he clears waivers
// before the step and is there only if no team claims him; say when, and what the free-agent-only plan does instead.
export function claimNote(s){
 if(!s?.waiver)return null
 const instead=(s.if_claim_fails||[]).map(f=>`+ ${f.add} − ${f.drop} +${f.gain.toFixed(1)}`).join('; ')||'no add that day'
 return `${s.waiver.note}. If a team claims him, the free-agent plan that day: ${instead}`
}
const stepRow=s=>({chip:s.waivers?'off waivers, uncertain':'stream',value:finite(s.gain)?`+${s.gain.toFixed(1)} pts${s.waivers?' if unclaimed':''}`:null,
 note:claimNote(s),sanity:sanityChips(s)})
// Free agents autopilot's add rule left out: a count on the row, each name and its plain reason behind it.
// "fraud watch 0.65 ≥ 0.6 (borrowed_role, garbage_minutes)" reads "fragile 0.65: borrowed role, garbage minutes".
const readable=reason=>String(reason||'').replace(/fraud watch ([\d.]+) ≥ [\d.]+ \(([^)]*)\)/,(_,v,flags)=>`fragile ${v}: ${flags.replaceAll('_',' ')}`).replaceAll('_',' ')
export const skippedNote=plan=>{const rows=plan?.fraud_skipped||[];return rows.length?{summary:`${rows.length} free agent${rows.length===1?'':'s'} skipped by autopilot's add rule`,rows:rows.map(f=>({name:f.name,reason:readable(f.reason)}))}:null}
export function moveRows(data){
 const steps=(data?.plan?.steps||[]).map(s=>({key:`step:${s.add_id}:${s.drop_id}`,when:weekday(s.date),text:`Add ${s.add}, drop ${s.drop}`,...stepRow(s)}))
 const ir=(data?.ir_moves||[]).map(m=>({key:`ir:${m.kind}:${m.add.id}:${m.drop.id}`,when:m.kind==='activate'&&(!m.back||m.back<=(data?.this_week?.from??data?.as_of?.slice(0,10)))?'Now':m.back?weekday(m.back):'When back',
  text:m.kind==='activate'?`Activate ${m.add.name}, drop ${m.drop.name}`:`Stash ${m.add.name} in IR, ${m.drop.name} when he's back`,
  skip:swapSkip(m),lead_guard:m.lead_guard,safe_from:m.safe_from,chip:m.espn_only?'Do in ESPN':'IR',value:[finite(m.next_week)?`${m.next_week>=0?'+':''}${m.next_week.toFixed(1)} next wk`:null,finite(m.ros)?`${m.ros>=0?'+':''}${m.ros.toFixed(1)}/g`:null].filter(Boolean).join(' · ')}))
 // A healthy player left in IR: the planner plans as if he were dropped; the activate row prices keeping him.
 const released=(data?.plan?.released||[]).map(n=>({key:`release:${n}`,when:'Now',text:`Saved scenario assumes ${n} leaves IR and is dropped`,chip:'IR',value:'or activate ↓'}))
 return [...released,...steps,...ir]
}
// Both weeks (owner 2026-11-10: a bare "Tue" read as today). Each row carries its date; each group its range
// and plan total. This week is Radar's saved add path, the same steps Home acts on.
const dated=d=>`${weekday(d)} ${d.slice(5)}`
const total=g=>finite(g)?` · ${g>=0?'+':''}${g.toFixed(1)} pts`:''
export function moveGroups(data){
 const rows=moveRows(data),next=new Map((data?.plan?.steps||[]).map(s=>[`step:${s.add_id}:${s.drop_id}`,s.date]))
 const tw=data?.this_week,nw=data?.week
 const risk=restRiskRows(data)
 const now=(tw?.steps||[]).map(s=>({key:`now:${s.add_id}:${s.drop_id}`,when:dated(s.date),text:`Add ${s.add}, drop ${s.drop}`,chip:s.conditional?'if still there':'today',value:finite(s.gain)?`+${s.gain.toFixed(1)} pts`:null,sanity:sanityChips(s)}))
 const claims=data?.plan?.claims,alone=data?.plan?.gain_free_agents_only
 return [
  {title:'This week',detail:tw?`${tw.from.slice(5)} – ${tw.through.slice(5)}${keepTotals(tw)}${restRiskTotal(data)}`:null,rows:[...now,...risk],empty:tw?.blocked_reason||'No stream planned this week',skipped:skippedNote(tw)},
  {title:'Next week',detail:nw?`${nw.from.slice(5)} – ${nw.through.slice(5)}${keepTotals(data?.plan)}${claims&&finite(alone)?` · free agents only +${alone.toFixed(1)} pts`:''}`:null,rows:rows.filter(r=>!r.key.startsWith('ir:')).map(r=>next.has(r.key)?{...r,when:dated(next.get(r.key))}:r),empty:'No stream planned next week',skipped:skippedNote(data?.plan)},
  {title:'IR',detail:null,rows:rows.filter(r=>r.key.startsWith('ir:')),empty:null},
 ].filter(g=>g.rows.length||g.empty)
}
// Long term (owner 2026-11-08), four views on one question: how the roster is built and who could join it.
// shape: core holds, the stream spots autopilot may rotate, and the IR slot (wasted while its player is healthy).
// now: free agents playable within two weeks, by rest-of-season points (value x games from their start).
// stash: free agents out longer, worth the IR slot at best. wire: rivals' players who may be dropped.
const OUTS=['OUT','INJURY_RESERVE','SUSPENSION']
const surname=n=>n.split(' ').filter(w=>!/^(Jr\.|Sr\.|II|III|IV)$/.test(w)).at(-1)
export function longTerm(data){
 const lt=data?.long_term
 if(!lt)return null
 const has=(p,f)=>(p.flags||[]).includes(f)
 const ours=(lt.ours||[]).map(p=>({...p,protected:has(p,'guarded hold')||has(p,'pin: hold')}))
 const ir=ours.filter(p=>has(p,'IR')).map(p=>({...p,healthy:!(p.flags||[]).some(f=>OUTS.includes(f))}))
 for(const p of ir)p.note=p.healthy?` (healthy, slot wasted${finite(p.ir_points_lost)&&p.ir_points_lost>0?` · ${p.ir_points_lost} pts lost`:''})`:''
 const stream=ours.filter(p=>!has(p,'IR')&&!p.protected&&!has(p,'hold list'))
 const core=ours.filter(p=>!has(p,'IR')&&!stream.includes(p))
 const weakest=ours.filter(p=>!p.protected&&!has(p,'IR')).sort((a,b)=>a.value-b.value)[0]||null
 const vs=p=>weakest&&finite(p.value)?p.value-weakest.value:null
 // had: our own drops of him this season (owner 2026-11-18: "many of these people we have had ... be cautious").
 const had=p=>{const d=p.dropped||[];return d.length?`we dropped him ${d.length>1?`${d.length}× · last `:''}${d[d.length-1].slice(5)}`:null}
 const bets=(lt.bets||[]).map(p=>({...p,skip:swapSkip(p)}))
 const now=bets.filter(p=>!p.skip).map(p=>({...p,vs:vs(p),had:had(p),state:p.status==='WAIVERS'?'waivers':p.injury&&p.injury!=='ACTIVE'&&p.back?`back ${weekday(p.back)} ${p.back.slice(5)}`:'healthy'}))
 const stash=(lt.stash||[]).map(p=>({...p,vs:vs(p)}))
 const points=[...now,...stash].map(p=>p.points).filter(finite)
 const values=[...ours,...(lt.wire?.rows||[])].map(p=>p.value).filter(finite)
 return {ours,core,stream,ir,weakest,now,skippedPickups:bets.filter(p=>p.skip),stash,bar:lt.hold_bar,min:0,max:Math.ceil(Math.max(...values)/5)*5,
  pointsMax:points.length?Math.ceil(Math.max(...points)/100)*100:0,wire:wireRows(lt.wire),surname}
}
// Wire watch: each row's team and where his season average ranks there, against our weakest on the same
// (trade workbench) basis. Scored after 7 days: the flagged drop rate against every other rival player.
export function wireRows(w){
 if(!w)return null
 if(w.blocked_reason)return {blocked:w.blocked_reason,rows:[]}
 const nth=['lowest','2nd-lowest','3rd-lowest']
 const s=w.score||{},rate=k=>s[k]?.of?`${s[k].dropped}/${s[k].of}`:null
 return {weakest:w.weakest,rows:(w.rows||[]).map(r=>({...r,detail:`${r.fantasy_team} · ${nth[r.rank-1]||`#${r.rank}`} · ${r.average}/g`})),
  score:s.matured?`Scored ${s.matured} day${s.matured===1?'':'s'}: flagged dropped ${rate('flagged')||'0/0'} vs rest ${rate('rest')||'0/0'} within ${s.horizon_days} days`:`Unproven · first score ${s.horizon_days} days after the first freeze`}
}

// Private matchup costs only; a release is a scenario, never an action.
export function holdCostRows(data){
 return (data?.hold_costs||[]).filter(r=>finite(r.cost)&&r.cost>0).sort((a,b)=>b.cost-a.cost).slice(0,3).map(r=>{
  const first=r.steps?.[0],today=first?.date===(data.this_week?.from||data.as_of?.slice(0,10))
  return {key:r.id,text:`${r.name} · ${r.tier} hold${r.expiry?` until ${r.expiry.slice(5,10)}`:''} · costs +${r.cost.toFixed(1)} this week${first?` · would start: Add ${first.add} ${today?'today':dated(first.date)}`:''}`}
 })
}

// Rest risk is unproven; single-sit losses include legal bench cover.
export function restRiskRows(data){
 const days=new Map()
 for(const r of data?.rest_risk?.rows||[]){
  if(!finite(r.p_sit))continue
  if(!days.has(r.date))days.set(r.date,[])
  days.get(r.date).push(`${r.name} ${Math.round(r.p_sit*100)}%`)
 }
 return [...days].sort(([a],[b])=>a.localeCompare(b)).map(([date,names])=>({key:`rest:${date}`,when:dated(date),text:`Rest risk: ${names.join(', ')}`,chip:'unproven',value:null}))
}
export function restRiskTotal(data){
 return ''
}

export function keepTotals(plan) {
 const n=v=>Number.isFinite(v)?v.toFixed(1):"unknown"
 return ` · gain ${n(plan?.gain)} · low case ${n(plan?.pool_x08_gain)} · keep cost spent ${n(plan?.keep_cost_spent)}`
}

// games-missed-v2.1 (owner 2026-11-12): unproven, display only. Share of team games played and per-game value
// after availability; pile-up is P(2+ of the hold list's top players mostly out) per two-week window.
// The share is a long-run rate from past seasons (owner 2026-11-15 read "plays 67%" on an injured Murray as a
// contradiction): it says how often he usually plays, not this absence. The tick is the league's rotation rate.
export function availability(p){
 const a=p?.availability
 if(!a||!finite(a.share))return null
 const pct=x=>`${Math.round(x*100)}%`
 return {share:a.share,league:finite(a.league)?a.league:null,text:`past seasons ${pct(a.share)}${finite(a.league)?` · league ${pct(a.league)}`:''}`,
  title:`games-missed-v2.1 (unproven): long-run share of team games played, from past seasons${finite(a.expected)?`; ${a.expected.toFixed(1)}/g after it`:''}`}
}
// march-v1.1 (owner 2026-11-13): unproven, light. Effective March games (durability, b2b, tier mix) against a
// league-average March; the line is that average. Games per week Mar 1-7/8-14/15-21/22-28, then tier mix
// per round (Mar 1-14/15-28), ramp weight and roster chance behind the keep term.
export function march(p){
 const m=p?.march
 if(!m||m.status!=='ok'||!finite(m.effective_games))return null
 const max=16
 const mix=m.mix&&finite(m.mix.early)?` · mix ×${m.mix.early.toFixed(2)}/${m.mix.late.toFixed(2)}`:''
 const w=finite(m.weight)?` · w ${m.weight.toFixed(2)}${finite(m.roster_chance)?` × ${Math.round(m.roster_chance*100)}%`:''}`:''
 return {fill:Math.min(1,m.effective_games/max),line:Math.min(1,(m.league_games||0)/max),
  // text is the row's visible label; detail (the full calculation) opens on tap or hover.
  text:`Mar ${m.games} g${finite(m.expected)?` · ${Math.round(m.expected)} pts`:''}`,
  detail:`Mar ${m.games} g ${(m.weeks||[]).join('/')}${finite(m.expected)?` · ${Math.round(m.expected)} pts`:''}${mix}${w}${finite(m.term)&&m.term!==0?` · keep ${m.term>0?'+':''}${m.term.toFixed(1)}`:''}`}
}
// Forward test (ledger row g): v2.1 minus horizon-v1 Brier per window, interval below zero passes.
export function forwardTest(data){
 const f=data?.long_term?.forward_test
 if(!f)return null
 const rows=['2w','4w'].map(k=>{const w=f.windows?.[k]||{}
  return {label:k,games:w.games||0,gap:w.gap,lo:w.interval?.[0],hi:w.interval?.[1]}})
 const scale=Math.max(.01,...rows.flatMap(r=>[r.lo,r.hi].filter(finite).map(Math.abs)))
 return {status:f.status,need:`${f.min_players} players · ${f.min_freeze_days} freeze dates`,frozen:f.frozen?.days||0,scale,rows}
}
export function pileUp(data){
 const r=data?.long_term?.pile_up
 if(!r?.windows?.length)return null
 return {top:r.top,names:(r.players||[]).map(p=>surname(p.name)),
  same:r.windows.every(w=>Math.round(w.p_two_plus*100)===Math.round(r.windows[0].p_two_plus*100)),
  rows:r.windows.map(w=>({label:w.label,range:`${w.start.slice(5)} – ${w.end.slice(5)}`,p:w.p_two_plus,
   pct:`≥${Math.round(w.p_two_plus*100)}%${w.unknown?` +${w.unknown}?`:''}`,expected:w.expected_out})),
  // A floor (owner 2026-11-12): the walk-forward saw real pile-ups run higher, most of all late season.
  floor:'At least: real late-season pile-ups ran ~58% vs 26% predicted (walk-forward)'}
}

// Trade watch (trade-watch-v1, owner 2026-11-13): one row per owner-watched package. The bar is minutes since
// the target's return as a share of his minutes before it, on 0–120%; the line is the 90% "normal" bar.
// Display only; a ready row is a prompt to review, never an offer.
const WATCH_TONE={ready:'success',gone:'danger'}
export function tradeWatchRows(data){
 const v=data?.trade_watches
 if(!v?.rows?.length)return null
 const max=1.2,normal=v.normal??0.9
 return {line:normal/max,rows:v.rows.map(w=>({key:w.id,label:`${w.give.name} for ${w.get.name}`,partner:w.partner.name,
  status:w.status,tone:WATCH_TONE[w.status]||'muted',reason:w.reason,
  back:`${w.games_back??0} of ${v.games_back??2}+ games back`,
  fill:finite(w.ratio)?Math.min(1,w.ratio/max):0,pct:finite(w.ratio)?`${Math.round(w.ratio*100)}%`:'—',
  verdict:w.status==='ready'&&w.comparison?`whatif: ${w.comparison}${w.caveats?.length?` · ${w.caveats.join(' · ')}`:''}`:null}))}
}

// news-watch-v1 suggestions (owner 2026-11-13): our players the news calls open-ended or longer than ESPN's
// date. The command is the owner's to run; the watch never sets the override. Display only.
export function newsSuggestionRows(data){
 const rows=data?.news_suggestions
 if(!rows?.length)return null
 return rows.map(s=>({key:s.id,name:s.name,label:s.label,espn:s.espn_return?`ESPN back ${s.espn_return.slice(5)}`:'ESPN no date',until:s.until,command:s.command}))
}

// limbo-events-v1 reminders: a no-timeline override ending tomorrow while news still says away, or a team change
// on a player with an override (with the clear command). The owner decides; nothing here changes the policy.
export function limboReminderRows(data){
 const rows=data?.limbo_reminders
 if(!rows?.length)return null
 return rows.map(r=>({key:`${r.kind}${r.id}`,name:r.name,text:r.text,until:r.until,command:r.command}))
}

// Next week's moves as lanes (owner 2026-11-15: "visualize why we are making moves without so many words").
// One lane per roster spot the plan streams: who holds it each day, a dot on every start. The original holder's
// starts come from the grid's baseline: a hold row (him all week) above the plan row (him, then each add with
// the starts the planner credits). Lane total = the sum of its steps' gains.
export function streamLanes(data){
 const grid=data?.grid||[],days=grid.map(d=>d.date)
 const steps=[...(data?.plan?.steps||[])].sort((a,b)=>a.date.localeCompare(b.date))
 if(!days.length||!steps.length)return null
 const at=d=>{const i=days.indexOf(d);return i>=0?i:d<days[0]?0:days.length}
 const lanes=[]
 for(const s of steps){
  let lane=lanes.find(l=>l.segments.at(-1).id===s.drop_id)
  if(!lane){lane={holder:s.drop,gain:0,segments:[{id:s.drop_id,name:s.drop,from:0,kind:'ours'}]};lanes.push(lane)}
  lane.segments.at(-1).to=at(s.date)
  lane.segments.push({id:s.add_id,name:s.add,from:at(s.date),kind:s.waivers?'claim':'add',gain:s.gain,credited:new Set((s.credited_games||[]).map(at))})
  if(finite(s.gain))lane.gain+=s.gain
 }
 return {days:days.map(d=>weekday(d)),lanes:lanes.map(l=>{
  const last=l.segments.at(-1);last.to=days.length
  const plays=new Set(grid.flatMap((d,i)=>(d.starting||[]).includes(l.holder)?[i]:[]))
  const marks=days.map((_,i)=>{const seg=l.segments.find(s=>i>=s.from&&i<s.to)
   if(seg?.kind!=='ours'&&seg?.credited.has(i))return 'gain'
   return plays.has(i)&&seg?.kind==='ours'?'ours':null})
  // A one-day span is too narrow for a name: initials (TJ for Tre Jones), the full name on hover and in the move list.
  return {holder:l.holder,surname:surname(l.holder),gain:l.gain,marks,hold:days.map((_,i)=>plays.has(i)?'ours':null),
   before:plays.size,after:marks.filter(m=>m==='ours'||m==='gain').length,
   segments:l.segments.filter(s=>s.to>s.from).map(s=>({...s,surname:s.to-s.from>1?surname(s.name):`${s.name[0]}${surname(s.name)[0]}`,credited:undefined}))}
 })}
}
// One compact row per step: day, who comes in and out, what it adds; chips only when a check needs a look.
export function stepLines(data){
 const max=Math.max(1,...(data?.plan?.steps||[]).map(s=>s.gain).filter(finite))
 return (data?.plan?.steps||[]).map(s=>({skip:swapSkip(s),key:`step:${s.add_id}:${s.drop_id}`,when:weekday(s.date),add:s.add,drop:s.drop,
  gain:finite(s.gain)?`+${s.gain.toFixed(1)}`:'—',fill:finite(s.gain)?Math.max(0,s.gain)/max:0,why:s.why||null,
  flags:[...(s.waivers?[{label:'off waivers, uncertain',tone:'muted',title:claimNote(s)}]:[]),
   ...sanityChips(s).filter(c=>c.tone!=='success')],note:claimNote(s)}))
}
// Lost starts (lost-starts-v2, owner 2026-11-13: the operations scoreboard): points we left on the table this season,
// one stacked bar by cause, then one bar per day of empty starts colored by whether an add was left that matchup.
export function lostStartsView(data){
 const v=data?.lost_starts,t=v?.totals
 if(!t)return null
 const fill=Math.max(0,t.fillable_projection||0),bench=Math.max(0,t.bench_losses||0),rest=Math.max(0,(t.projection||0)-fill)
 const total=bench+fill+rest
 const parts=[['bench','Benched a starter',bench],['fillable','Empty, an add could have filled it',fill],['stuck','Other empty starts',rest]]
  .map(([key,label,pts])=>({key,label,pts:Math.round(pts),share:total?pts/total:0}))
 const days=(v.days||[]).map(d=>{const e=d.empty||{},n=e.empty_starts
  return {date:d.date,n:Number.isFinite(n)?n:null,kind:!Number.isFinite(n)||n===0?'none':e.adds_left==null?'unknown':e.adds_left>0?'fillable':'stuck',
   title:`${dated(d.date)}: ${Number.isFinite(n)?n:'?'} empty${e.adds_left!=null?` · ${e.adds_left} adds left`:''}${(d.losses||[]).length?` · ${d.losses.length} benched`:''}`}})
 const top=Math.max(1,...days.map(d=>d.n||0))
 return {total:Math.round(total),parts,days:days.map(d=>({...d,h:(d.n||0)/top})),top,
  actual:Math.round((t.actual||0)+bench),unpriced:t.unknown_pricing||0,
  from:days[0]?.date?dated(days[0].date):null,through:days.at(-1)?.date?dated(days.at(-1).date):null}
}
// When an injured free agent could take our IR slot (owner 2026-11-15: "how he compares to Murray as my IR"):
// each one's reported return against the day our IR player is due back. Dates only, no model numbers; a return
// after that line means he could sit in IR from then and cost a bench spot only before it.
export function irTimeline(data){
 // The stash freeze's own IR read (when its holder is due back) wins, so the chart and the rows' IR route agree.
 const lt=longTerm(data),ir=data?.stash?.ir,held=ir?.opens&&ir.holder?{name:ir.holder,back:ir.opens,healthy:false}:(lt?.ir||[]).find(p=>!p.healthy&&p.back)
 const rows=(data?.stash?.lanes?.stash_now||[]).filter(r=>r.reported_return).map(r=>({name:r.name,to:r.reported_return.slice(0,10)}))
 const start=(data?.as_of||'').slice(0,10)
 if(!held||!rows.length||!start)return null
 const day=d=>Date.parse(`${d}T12:00:00Z`),end=Math.max(day(held.back),...rows.map(r=>day(r.to)))+7*864e5
 const x=d=>Math.max(0,Math.min(1,(day(d)-day(start))/(end-day(start))))
 const md=d=>new Date(day(d)).toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'})
 return {holder:{name:surname(held.name),at:x(held.back),label:md(held.back)},
  rows:rows.sort((a,b)=>a.to.localeCompare(b.to)).map(r=>({name:surname(r.name),full:r.name,w:x(r.to),label:md(r.to),fits:r.to>held.back}))}
}
