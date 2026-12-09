import {signedFantasy} from './analytics-format.js'
import {offerRows} from './radar-view.js'
const finite=Number.isFinite
export function tradeOddsScope(trade){return trade.private_odds||trade.public_odds?'checked':trade.odds_scope==='points_only'&&trade.odds_reason?'points_only':'missing'}
// Who the ideas we show would bring back: counted only over board trades that pass the same gate as Moves (final
// review: 8 hidden, partner-losing Doncic long shots were advertised here).
export function tradeDrivers(data){const counts=new Map();for(const t of (data?.edge_trades||[]).filter(t=>worthShowing({trade:t})))for(const p of t.private_rationale||[])if(p.direction==='get'&&p.gap_ppg>0)counts.set(p.id,{...p,count:(counts.get(p.id)?.count||0)+1});return [...counts.values()].sort((a,b)=>b.count-a.count).slice(0,4)}
export function tradeGains(trade){const ours=trade.our_private_gain??trade.our_gain,theirs=trade.partner_public_gain??trade.partner_gain??trade.their_gain;return {ours:finite(ours)?ours:null,theirs:finite(theirs)?theirs:null}}
export const partnerPointsLoss=trade=>finite(trade?.partner_private_gain)&&trade.partner_private_gain<0
 ? `Partner ${signedFantasy(trade.partner_private_gain)} Courtside pts/wk`:null
export function tradeGate(trade){const loss=partnerPointsLoss(trade);if(loss)return {label:'Fail',reason:loss};const gain=tradeGains(trade);if(trade.our_roster_legal===false||trade.partner_roster_legal===false)return {label:'Blocked',reason:'A roster exceeds its limits'};if(trade.partner_playoff_loss)return {label:'Odds ↓',reason:partnerLossText(trade.partner_playoff_loss)};if(trade.blocked_reason)return {label:'Blocked',reason:trade.blocked_reason};if(gain.ours===null||gain.theirs===null)return {label:'Blocked',reason:'Gain inputs unavailable'};if(trade.stream_slot&&trade.stream_slot.model!=='bounded-stream-v1')return {label:'Blocked',reason:'Legacy freed-slot assumption; regenerate trades'};const perceived=trade.partner_perceived_gain,privateBasis=finite(trade.our_private_gain);if(privateBasis&&!finite(perceived))return {label:'Blocked',reason:'Partner Market gain unavailable'};if(['private','public'].some(lens=>{const o=trade[`${lens}_odds`];return o&&['our','partner'].some(side=>Number.isFinite(o[`${side}_before`])&&Number.isFinite(o[`${side}_after`])&&(o[`${side}_after`]<o[`${side}_before`]||(lens==='private'&&side==='our'&&o.our_after===o.our_before)))}))return {label:'Odds ↓',reason:'A saved odds check is flat or down'};if(['private_odds_did_not_rise','both_odds_did_not_rise','partner_odds_lower'].includes(trade.confirmation_status))return {label:'Odds ↓',reason:trade.confirmation_status==='partner_odds_lower'?'Their odds flat or down':'Our odds flat or down'};const pass=gain.ours>1&&gain.theirs>=(privateBasis?0:1)&&(!privateBasis||perceived>=1)&&trade.acceptance?.acceptable!==false;return {label:pass?'Pass':'Fail',reason:privateBasis?'App rule · Ours >1, partner ESPN ≥0, Market ≥1; legal caps':'App rule · ESPN gains >1 / ≥1; saved acceptance checks apply'}}
export const packageId=row=>`${row.partner_team_id}:${row.give?.map(p=>p.id).sort()}:${row.get?.map(p=>p.id).sort()}${row.our_drop?`:drop:${row.our_drop.id}`:''}`
export function tradeRows(data){
 const edges=data?.edge_trades||[],edgeIds=new Set(edges.map(packageId))
 const sends=(data?.send_out_trades||[]).filter(row=>!edgeIds.has(packageId(row)))
 const rows=[...edges.slice(0,3),...sends,...edges.slice(3)]
 const partners=new Map(),targets=new Map(),seen=new Set(),kept=[]
 for(const row of rows){
  const id=packageId(row)
  if(seen.has(id)||(partners.get(row.partner_team_id)||0)>=3||row.get?.some(p=>(targets.get(p.id)||0)>=2))continue
  seen.add(id);partners.set(row.partner_team_id,(partners.get(row.partner_team_id)||0)+1)
  row.get?.forEach(p=>targets.set(p.id,(targets.get(p.id)||0)+1));kept.push(row)
  if(kept.length===6)break
 }
 // Selection above keeps checked edges and the caps; the board then reads in our private-gain order (owner, 2026-11-04).
 return kept.sort((a,b)=>(tradeGains(b).ours??-Infinity)-(tradeGains(a).ours??-Infinity))
}
// Pending offers and the board on one basis, our Courtside gain per week over the same horizon
// (incoming.py prices offers with the trade board's LineupValue). An offer replaces the board row for
// the same package and keeps that row as `trade`, so its evidence and workbench survive the merge.
// Unknown coverage stays unknown: offers is null when the check failed. Board ideas whose saved odds
// check is flat or down (gate Odds ↓, chip "No odds gain") rank below every other row, chip kept.
export const noOddsGain=row=>!row.offer&&!!row.trade&&tradeGate(row.trade).label==='Odds ↓'
export function tradeMoveRows(data,now=Date.now(),{board=true,offers=true}={}){
 const covered=offers&&!data?.incoming_stale
 const pending=covered?offerRows(data,now):[],ids=new Set(pending.map(packageId))
 const boardRows=board?tradeRows({...data,edge_trades:data?.edge_trades?.filter(t=>!partnerPointsLoss(t)),
  send_out_trades:data?.send_out_trades?.filter(t=>!partnerPointsLoss(t))}):[]
 const boardEvidence=[...boardRows,...(data?.edge_trades||[]),...(data?.send_out_trades||[])]
 const rows=[...pending.map(offer=>({offer,ours:offer.ours,trade:boardEvidence.find(t=>packageId(t)===packageId(offer))||null})),
  ...boardRows.filter(t=>!ids.has(packageId(t))).map(trade=>({trade,ours:tradeGains(trade).ours}))]
 return {rows:mergeVariants(rows.sort((a,b)=>noOddsGain(a)-noOddsGain(b)||(b.ours??-Infinity)-(a.ours??-Infinity))),offers:covered?pending.length:null}
}
// Owner 2026-11-21 ("cutting down on the awful bad trades and suggestions"): Moves shows a board idea only when it
// passes the app's own gate and the partner is not a long shot; a pending offer always shows. At most SHOWN_TRADES.
export const SHOWN_TRADES=3
export const worthShowing=row=>!!row.offer||(!!row.trade&&tradeGate(row.trade).label==='Pass'&&row.trade.acceptance_estimate?.label!=='long shot')
export function shownTradeRows(rows){
 let ideas=0
 const shown=[]
 for(const row of rows){
  if(!worthShowing(row))continue
  if(!row.offer){
   if(ideas>=SHOWN_TRADES)continue
   ideas+=1
  }
  shown.push({...row,variants:(row.variants||[]).filter(worthShowing)})
 }
 return shown
}
export const partnerLossText=loss=>loss?`Partner loses ${loss.pp.toFixed(2)} pp in ${loss.basis} playoff odds · unlikely`:null
// Board rows with the same partner and either the same players coming back or the same players
// going out are one move told several ways (only one can happen): the best (first in our-gain order)
// leads and keeps the rest as `variants`. Offers stay their own rows.
const ids=players=>players?.map(p=>p.id).sort()
export const targetId=row=>`${row.partner_team_id}:${ids(row.get)}`
export const sendId=row=>`${row.partner_team_id}:${ids(row.give)}`
export function mergeVariants(rows){
 const leads=new Map(),out=[]
 for(const row of rows){
  const keys=row.offer?[]:[`get:${targetId(row.trade)}`,`give:${sendId(row.trade)}`],lead=keys.map(k=>leads.get(k)).find(Boolean)
  if(lead){lead.variants.push(row);continue}
  const kept={...row,variants:[]};keys.forEach(k=>leads.set(k,kept));out.push(kept)
 }
 return out
}
// What the variants share with their lead, for the expanded list's heading.
export function variantsHeading(trade,variants){
 const names=players=>players.map(p=>p.name).join(' + ')
 if(variants.every(v=>targetId(v.trade)===targetId(trade)))return `Other ways to get ${names(trade.get)}`
 if(variants.every(v=>sendId(v.trade)===sendId(trade)))return `Other ways to trade ${names(trade.give)}`
 return `Other ways with ${trade.partner_team_name||'this partner'}`
}
// acceptance-v1 as a picture: what we give (the partner gets) and what we get (the partner gives) on one
// scale, each segment one player's star-weighted perceived value. The ticks sit on the give bar where it
// must reach to clear the row's plausible and likely bars (they move with need and trade activity).
// Zero-value pieces (replacement level) are listed as `free`: they add nothing to the partner. A segment
// narrower than LABEL_PCT is drawn bare (`label` false) and its face moves beside the bar.
const LABEL_PCT=10
export function valueBalance(trade){
 const e=trade.acceptance_estimate
 if(trade.partner_market||!e||e.label==='unknown'||!e.pieces?.length||!finite(e.partner_gets)||!finite(e.partner_gives))return null
 const scale=Math.max(e.partner_gets,e.partner_gives*(e.likely_bar??1.15),1e-9),pct=v=>Math.min(100,v/scale*100)
 const players=new Map([...(trade.give||[]),...(trade.get||[])].map(p=>[p.id,p]))
 const side=s=>{const pieces=e.pieces.filter(p=>p.side===s).map(p=>({...players.get(p.id),id:p.id,value:p.value,pct:pct(p.value),label:pct(p.value)>=LABEL_PCT})).sort((a,b)=>b.value-a.value);return {segments:pieces.filter(p=>p.value>0),free:pieces.filter(p=>!(p.value>0)),beside:pieces.filter(p=>!p.label),total:s==='give'?e.partner_gets:e.partner_gives}}
 return {give:side('give'),get:side('get'),
  ticks:[['plausible',e.plausible_bar??1],['likely',e.likely_bar??1.15]].map(([kind,bar])=>({kind,bar,pct:pct(e.partner_gives*bar)})),
  dots:acceptDots(e.label),label:e.label,ratio:e.ratio,fills:e.fills_need||[]}
}
// Three dots, all one state: filled = likely, half = plausible, empty = long shot.
export const acceptDots=label=>Array(3).fill({likely:'full',plausible:'half','long shot':'empty'}[label]||null)
// Our gain (Courtside) against theirs (ESPN), diverging from the middle on the row's own scale.
export function gainBalance(trade){
 const {ours,theirs}=tradeGains(trade);if(ours===null||theirs===null)return null
 const scale=Math.max(Math.abs(ours),Math.abs(theirs),1e-9)
 return {ours,theirs,oursPct:Math.abs(ours)/scale*100,theirsPct:Math.abs(theirs)/scale*100}
}
// Owner 2026-11-21: one short two-for-one list. The lanes (drafted piece, recent form) merge, duplicates and long shots
// drop, and a brand star appears only with a concrete sell reason (AGENTS.md). At most SHOWN_PACKAGES.
export const SHOWN_PACKAGES=3
export function shownPackages(lens){
 const key=row=>`${(row.give||[]).map(p=>p.id).join('+')}:${(row.get||[]).map(p=>p.id).join('+')}`
 const seen=new Set(),out=[]
 for(const row of [...(lens?.rows||[]),...(lens?.held_rows||[]),...(lens?.form_rows||[])]){
  // Our side too (final review): a package that loses us points through March is not an idea, whatever its 4 weeks say.
  const throughMarch=row.teams?.[0]?.through_march_gain
  if(row.error||partnerPointsLoss({partner_private_gain:row.teams?.at(-1)?.four_week?.private?.gain})||(finite(throughMarch)&&throughMarch<0)
   ||seen.has(key(row))||(row.brand||[]).some(p=>!(p.sell_reasons||[]).length))continue
  seen.add(key(row));out.push(row)
 }
 return out.slice(0,SHOWN_PACKAGES)
}
