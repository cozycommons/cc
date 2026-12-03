import {safeUrl} from './pundit-feed-view.js'
// The player sheet: one player's recent points, minutes, health, next games and eye test, from feeds
// Home already reads. Display only. Box lines come from eye-test's recent_fpts (facts, not eye test);
// the minutes trend, lines and takes stay labeled eye test.
import {eyeLines,NOT_PLAYING} from './roster-view.js'
import {statusLabel} from './ui/state.js'
import {playerTags,newsTag,absenceTag,limboTag} from './tag-view.js'
import {needFor} from './whatif-view.js'
const day=v=>{const d=new Date(`${v}T12:00:00`);return Number.isFinite(+d)?d.toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'}):null}
const ids=p=>String(p?.id??'')
const short=v=>{const d=new Date(`${v}T12:00:00`);return Number.isFinite(+d)?d.toLocaleDateString('en-US',{month:'short',day:'numeric'}):v}
// garbage-v1 from play-by-play, newest first: 4th-quarter minutes at a 20+ point margin. Eye test only.
export function blowouts(rows){return rows.filter(r=>r.garbage&&!r.dnp).slice(-3).reverse().map(r=>{const g=r.garbage
 return `${short(r.date)} ${g.minutes.toFixed(1)} of ${r.minutes} min${g.flag==='garbage'?', mostly garbage':g.flag==='ambiguous'?', unclear':''}${g.judge?`, judge ${g.judge.answer} ${Math.round(g.judge.confidence*100)}%`:''}`})}
// The richest capture of this player: radar's roster or pool card, overlaid with the row that opened it.
export function sheetPlayer(player,{radar,today}={}){
 const id=ids(player),card=[...(radar?.roster_review||[]),...(radar?.available||[])].find(p=>ids(p)===id)||{},now=(today?.players||[]).find(p=>ids(p)===id)
 return {...card,...player,...(now?{game:now.game,health:now.injury||player.health}:{})}
}
// Points or minutes on one line, oldest first; DNP games are gaps marked at the floor.
export function spark(rows,key,width=120,height=32){
 const played=rows.filter(r=>!r.dnp&&Number.isFinite(r[key]))
 if(played.length<2)return null
 const high=Math.max(1,...played.map(r=>r[key])),x=i=>rows.length<2?0:i/(rows.length-1)*width,y=v=>height-2-v/high*(height-4)
 return {points:rows.map((r,i)=>!r.dnp&&Number.isFinite(r[key])?`${x(i).toFixed(1)},${y(r[key]).toFixed(1)}`:null).filter(Boolean).join(' '),
  dnp:rows.map((r,i)=>r.dnp?x(i):null).filter(v=>v!==null),last:{x:x(rows.findLastIndex(r=>!r.dnp&&Number.isFinite(r[key]))),y:y(played.at(-1)[key])},
  latest:played.at(-1)[key],mean:played.reduce((s,r)=>s+r[key],0)/played.length,high,games:played.length,dnps:rows.length-played.length}
}
// role-v1 from the saved daily freeze: role, minutes before → now, trend and its cause. Unproven, display only.
// role-v1.1: under 10 played games the trajectory (established → recent minutes, label) stands in for the trend.
export function roleLine(r){if(!r?.role)return null
 const t=!r.trend&&Number.isFinite(r.trajectory?.established)?r.trajectory:null
 const mins=t?` · ${Math.round(t.established)}→${Math.round(t.now)} min`:Number.isFinite(r.prior_minutes)&&Number.isFinite(r.minutes)?` · ${Math.round(r.prior_minutes)}→${Math.round(r.minutes)} min`:''
 const why=r.cause?` (${r.cause}${r.covering?.length?`: ${r.covering.slice(0,2).join(', ')}`:''})`:''
 const trend=r.trend||t?.label
 return `${r.role}${mins}${trend?` · ${trend}${why}`:''}${r.position_context?` · ${r.position_context}`:''} · unproven`}
export function sheetView(player,{radar,today,simulation,eye}={}){
 const p=sheetPlayer(player,{radar,today}),id=ids(p),recent=eye?.recent_fpts?.[id]||[],note=eye?.players?.[id]
 const health=p.health||p.health_context?.status||p.injury||'UNKNOWN',report=p.injury_report,returns=simulation?.injury_returns?.[id]
 const hurt=NOT_PLAYING.includes(health)||health==='DAY_TO_DAY',back=health==='DAY_TO_DAY'?null:returns?.first_back||report?.return_date||null
 // Today's game leads while it has not finished. Later dates: the depth chart's next games, plus the
 // full team schedule radar keeps for injured players.
 const date=radar?.date||today?.date,game=p.game&&p.game.state!=='post'?p.game:null
 const later=[...new Set([...(p.season_dates||[]),...(p.role_context?.games||[]).map(g=>g.date)])].filter(d=>d&&(!date||d>date)).sort().slice(0,game?3:4).map(d=>({date:d,label:day(d)}))
 const trend=note?.minutes_trend
 return {player:p,id,recent,fpts:spark(recent,'fpts'),minutes:spark(recent,'minutes'),
  health:{status:health,label:statusLabel(health)||'Active',hurt,type:report?.type||returns?.injury_type||null,back,backLabel:back&&day(back),provisional:!!back},
  today:game,next:later,need:needFor(radar,p),
  trend:trend?eyeLines({minutes_trend:trend})[0]:null,blowouts:blowouts(recent),role:roleLine(note?.role),vacated:note?.vacated,
  // One tag per player (the strongest Bench risk or Teammate out); its evidence opens on tap.
  tag:playerTags(eye,p)[0]||null,
  // news-watch-v1: web-news status with its sources, beside health; unproven.
  news:newsTag(note?.news),
  // absence-v1: official reason and circumstance flags beside the news tag; unproven.
  absence:absenceTag(note?.absence),
  // limbo-events-v1: team change, IR eligibility, override ending; display only.
  limbo:limboTag(note?.limbo),
  // limbo-v1: hold or pivot for a player away with no timeline, with the real cases; unproven.
  limboHold:note?.limbo_hold||null,
  eye:eyeLines(note?{...note,minutes_trend:null,takes:[]}:null),
  takes:(note?.takes||[]).map(t=>({line:eyeLines({takes:[t]})[0],url:safeUrl(t.url)}))}
}
