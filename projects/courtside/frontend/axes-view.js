// The player axes strip: one fixed set, same order and scale on every surface (Moves, the player
// sheet, both sides of a trade). Each axis is 0–1 of its own fixed scale; `text` is the source number a
// tap reveals. Display only: no axis feeds a decision. Fragile is the one axis where higher is worse.
const finite=Number.isFinite
const one=v=>finite(v)?String(Math.round(v*10)/10):'?'
const clamp=v=>Math.max(0,Math.min(1,v))
export const AXES=[
 {key:'value',label:'Value',short:'Val'},{key:'minutes',label:'Minutes',short:'Min'},{key:'games',label:'Games',short:'Gm'},
 {key:'form',label:'Form',short:'L5'},{key:'health',label:'Health',short:'Hlth'},{key:'fragile',label:'Fragile',short:'Frg',worse:true},
 {key:'pundits',label:'Pundits',short:'Pnd'}]
// Fixed full-bar scales, so a bar means the same length everywhere.
export const SCALE={value:50,minutes:40,games:8,form:50}
// Play share by ESPN status, the display reading of forecast_model.availability's tiers.
const HEALTH={ACTIVE:1,PROBABLE:.9,DAY_TO_DAY:.6,QUESTIONABLE:.5,DOUBTFUL:.25,OUT:0,INJURY_RESERVE:0,SUSPENSION:0}
const STANCE={buy:1,add:1,stream:.8,hold:.6,sell:.2,drop:.1}
const ids=p=>String(p?.id??'')
// Autopilot's per-game ros_value (radar basis_values, or the hold list for our roster), else Courtside v2.
export function valueOf(player,{radar,autopilot}={}){
 const id=ids(player),saved=radar?.basis_values,v=saved?.values?.[id]
 if(finite(v))return {value:v,source:saved.source==='autopilot'?'autopilot per game':'ESPN per game, autopilot basis unavailable'}
 const held=(autopilot?.hold_bar?.players||[]).find(p=>ids(p)===id)
 if(finite(held?.value))return {value:held.value,source:'autopilot hold list per game'}
 if(finite(player?.private_ppg))return {value:player.private_ppg,source:'Courtside v2 per game'}
 return {value:null,source:'not captured'}
}
// Last five played games from settled box lines (eye-test recent_fpts, facts).
export function lastFive(rows=[]){const p=rows.filter(r=>!r.dnp&&finite(r.fpts)).slice(-5);return p.length?{games:p.length,mean:p.reduce((s,r)=>s+r.fpts,0)/p.length}:null}
const card=(player,radar)=>[...(radar?.roster_review||[]),...(radar?.available||[])].find(p=>ids(p)===ids(player))||{}
// Second nights of a back-to-back left this matchup (server back_to_back), shown in the Games detail only.
const secondNights=(c,radar,sim)=>Object.entries(sim?.back_to_back||{}).filter(([d,t])=>(!radar?.date||d>=radar.date)&&Number.isFinite(c.team)&&t.includes(c.team)).length
export function playerAxes(player,feeds={}){
 const {radar,eye,lenses,simulation}=feeds,id=ids(player),c={...(lenses||[]).find(p=>ids(p)===id),...card(player,radar),...player},note=eye?.players?.[id]||{}
 const v=valueOf(c,feeds),trend=note.minutes_trend,minutes=finite(trend?.minutes)?trend.minutes:finite(c.recent_minutes)?c.recent_minutes:null
 const sc=c.schedule_context,left=sc?.matchup_remaining?.games,next=sc?.next_week?.games,games=finite(left)&&finite(next)?left+next:null
 const l5=lastFive(eye?.recent_fpts?.[id]),status=c.health_context?.status||c.health||c.injury||null,health=status?HEALTH[status]:undefined
 const fw=note.fraud_watch,watched=eye?.fraud_watch?.status==='ok',takes=(note.takes||[]).filter(t=>STANCE[t.stance]!=null),take=takes.at(-1)
 const row=(key,raw,text,source,extra={})=>({...AXES.find(a=>a.key===key),raw,value:raw==null?null:clamp(raw),text,source,...extra})
 return [
  row('value',finite(v.value)?v.value/SCALE.value:null,`${one(v.value)}/g`,v.source),
  row('minutes',finite(minutes)?minutes/SCALE.minutes:null,finite(minutes)?`${one(minutes)} min${finite(trend?.espn_minutes)?` · ESPN ${one(trend.espn_minutes)}`:''}`:'?',trend?'minutes-trend-v1':'last 3 games',{tone:finite(trend?.minutes)&&finite(trend?.espn_minutes)?trend.minutes-trend.espn_minutes>=2?'up':trend.minutes-trend.espn_minutes<=-2?'down':null:null}),
  row('games',finite(games)?games/SCALE.games:null,finite(games)?`${left} left + ${next} next wk${simulation?.back_to_back&&secondNights(c,radar,simulation)?` · ${secondNights(c,radar,simulation)} b2b`:''}`:'?','ESPN schedule'),
  row('form',l5?l5.mean/SCALE.form:null,l5?`${one(l5.mean)} FPTS · last ${l5.games}`:'?','settled box lines'),
  row('health',health??null,status?status.replaceAll('_',' ').toLowerCase():'?','ESPN status'),
  row('fragile',fw?.fragility??(watched?0:null),fw?`${Math.round(fw.fragility*100)}% · ${(fw.flags||[]).map(f=>f.replaceAll('_',' ')).join(', ')}`:watched?'not flagged':'?','fraud-watch-v1, unproven'),
  row('pundits',take?STANCE[take.stance]:null,take?`${take.stance}${takes.length>1?` · ${takes.length} takes`:''}`:'no take',take?.creator||'pundit takes')]
}
