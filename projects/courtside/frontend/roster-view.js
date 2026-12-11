import {creatorLabel,sentimentText} from './pundit-view.js'
const finite=v=>Number.isFinite(v)?v:null
// health: optional id -> status from a fresher feed (ESPN today); v2 then uses that status.
export function rosterRows(data,breakouts,free=false,query='',healthNow={}){
 const byId=new Map((breakouts?.rows||[]).map(p=>[p.id,p]))
 const model=data?.model,availability=model?.availability,shrink=data?.market?.shrink??model?.shrink?.factor
 return (free?data?.available||[]:data?.roster_review||[]).filter(p=>!free||p.status==='FREEAGENT'&&p.on_team===0).filter(p=>p.name.toLowerCase().includes(query.toLowerCase())).map(p=>{
  const role=byId.get(p.id),health=healthNow?.[p.id]||p.health_context?.status||p.injury||'UNKNOWN'
  const probability=health==='ACTIVE'?availability?.ACTIVE:health==='DAY_TO_DAY'?availability?.DAY_TO_DAY:['OUT','INJURY_RESERVE'].includes(health)?availability?.OUT_next_game:null
  const v2=Number.isFinite(p.projection)&&Number.isFinite(probability)&&Number.isFinite(shrink)?Math.max(0,p.projection)*probability*shrink:null
  return {...p,health,v2,role_observed_at:breakouts?.as_of,games:(p.minutes_history??role?.minutes_history??[]).slice(-14),minutes_reason:p.minutes_history===undefined&&role?.minutes_history===undefined?'Minutes history not captured; refresh Radar':'Two cached games needed',role_metrics:role?.evidence||[],role_uplift:finite(role?.uplift),minutes:finite(role?.metrics?.minutes??role?.recent_minutes)}
 }).sort((a,b)=>free?(b.v2??-Infinity)-(a.v2??-Infinity):a.slot-b.slot||(b.v2??-Infinity)-(a.v2??-Infinity))
}
export function healthDetail(p){const h=p.health_context;return `${p.health} · missed ${h?.missed_games??'?'} · possible exits ${h?.possible_injury_exits??'?'} · ${h?.observed_games??0} cached games`}
export function roleDetail(p){return p.injury_opening?.length?`App rule · Role depends on ${p.injury_opening.join(', ')} out`:'Role dependence unverified'}
export const position=p=>p.pos||({1:'PG',2:'SG',3:'SF',4:'PF',5:'C'})[p.position]||'—'

import {valueLine} from './player-value-view.js'
export const healthyIR=p=>(p.slot_name?p.slot_name==='IR':p.slot===13)&&['ACTIVE','DAY_TO_DAY'].includes(p.health)
// Eye test (/api/eye-test): shadows and research shown beside a player, never decision inputs.
export const EYE_SWING=2
const one=v=>Number.isFinite(v)?v.toFixed(1):'—'
const day=v=>{const d=new Date(v);return Number.isFinite(+d)?d.toLocaleDateString('en-US',{month:'short',day:'numeric'}):'—'}
export function eyeSwing(eye){const t=eye?.minutes_trend;if(!t||!Number.isFinite(t.points)||!Number.isFinite(t.baseline))return 0;const gap=t.points-t.baseline;return Math.abs(gap)>=EYE_SWING?Math.sign(gap):0}
export function eyeLines(eye){
 if(!eye)return []
 const t=eye.minutes_trend,l=eye.line,out=[]
 if(t)out.push(`Minutes trend ${one(t.minutes)} min (ESPN ${one(t.espn_minutes)}) · ${one(t.points)} vs ${one(t.baseline)} FPTS if playing${t.basis==='returning'?` · returning after ${t.games_missed} missed`:t.basis==='projection_only'?' · no played games yet':''}`)
 const v=valueLine(eye)
 if(v)out.push(v)
 if(l)out.push(`Next game O/U ${one(l.total)}${Number.isFinite(l.open_total)&&l.open_total!==l.total?` (opened ${one(l.open_total)})`:''} · spread ${Number.isFinite(l.spread)?`±${one(l.spread)}`:'—'} · ${l.provider||'line'}`)
 const j=eye.judge_absence
 if(j)out.push(`Judge (unproven): ${(j.absence_kind||'other').replace('_',' ')}${j.start_date?` from ${j.start_date}`:''}${Number.isFinite(j.expected_games)?` · ${j.expected_games} game${j.expected_games===1?'':'s'}`:''} · ${Math.round(j.confidence*100)}%${j.source?` · ${j.source}`:''}`)
 const f=eye.fraud_watch
 if(f?.flags?.length)out.push(`Fraud watch (unproven): fragility ${Math.round(f.fragility*100)}% · ${f.flags.map(k=>f.reasons?.[k]||k.replaceAll('_',' ')).join(' · ')}`)
 const sentiment=eye.pundit_sentiment
 if(sentiment)out.push(`Pundit sentiment · ${sentiment.window_days} days · ${sentimentText(sentiment)} · unproven`)
 for(const k of eye.takes||[])out.push(`${creatorLabel(k)}${k.kind==='comment_reply'?' comment reply':''} ${day(k.published_at)}: ${k.stance} (${k.filtered?'filtered · category only':k.label}) · ${k.reason||''}${k.kind==='comment_reply'&&k.question?` · asked: ${k.question}`:''}`)
 return out
}
// Today's lineup (/api/today) owns membership, slots and health: a player the radar capture still
// lists after a drop never shows. Radar rows only add evidence (v2, minutes, schedule, role) by id.
const SLOT_ORDER=['PG','SG','SF','PF','C','G','F','UTIL','BENCH','IR']
const SLOT_IDS={0:'PG',1:'SG',2:'SF',3:'PF',4:'C',5:'G',6:'F',11:'UTIL',12:'BENCH',13:'IR'}
export const NOT_PLAYING=['OUT','INJURY_RESERVE','SUSPENSION']
export const slotLabel=slot=>slot==='BENCH'?'BE':slot||'?'
export const todayHealth=today=>Object.fromEntries((today?.players||[]).map(p=>[p.id,p.injury||'UNKNOWN']))
export function lineupView(today,rows=[]){
 const known=Array.isArray(today?.players),extra=new Map((rows||[]).map(p=>[p.id,p]))
 const players=known?today.players.map(t=>{const r=extra.get(t.id)||{},health=t.injury||'UNKNOWN';return {...r,id:t.id,name:t.name||r.name,injury:health,health,health_context:{...r.health_context,status:health},slot_name:t.slot,target:t.target??null,locked:!!t.locked,game:t.game,today_points:t.points??null,today_projection:t.projection??null,projection_source:t.projection_source,espn_projection:t.espn_projection??null,starter:!!t.starter,v2:r.v2??null,games:r.games||[]}})
  :(rows||[]).map(p=>({...p,slot_name:SLOT_IDS[p.slot]??'?',target:null,locked:false,game:undefined,today_points:null,today_projection:null,starter:![12,13].includes(p.slot)}))
 const order=p=>{const i=SLOT_ORDER.indexOf(p.slot_name);return i<0?SLOT_ORDER.length:i}
 players.sort((a,b)=>order(a)-order(b)||(b.v2??-Infinity)-(a.v2??-Infinity))
 // A start is empty when its player has no game today or cannot play in it.
 const starters=players.filter(p=>p.starter),recs=known?today.recommendations||[]:[]
 const start=recs.filter(r=>['BENCH','IR'].includes(r.from)&&!['BENCH','IR'].includes(r.to)),sit=recs.filter(r=>r.to==='BENCH'&&r.from!=='BENCH')
 const status=!known?null:today.complete?'Final':today.conflicts?.length?'Blocked':recs.length?'Not set':'Set'
 return {players,known,status,starters:starters.length,empty:known?starters.filter(p=>!playsToday(p)):[],start,sit,recommendations:recs,swaps:recs.length-start.length-sit.length,
  locked:players.filter(p=>p.locked).length,actionable:recs.every(r=>r.actionable!==false),conflicts:known?today.conflicts||[]:[]}
}
export const playsToday=p=>!!p.game&&!NOT_PLAYING.includes(p.health||p.injury)
// What the lineup engine's pregame number is (espn.lineup.player_value's source).
// matchup-v2.2 / matchup-v2: the lineup job's own start values (lineup_values: our per-game × chance to play).
const OURS='Courtside per game × chance to play'
const BASIS={'matchup-v2.2':OURS,'matchup-v2':OURS,day_projection:'ESPN projection for today',season_projection_average:'ESPN season projection per game',recent7:'last 7 days, per day',season:'season actual, per day',projection:'ESPN season projection, per day',none:'no projection'}
export function projectionBasis(players=[]){const sources=[...new Set(players.filter(playsToday).map(p=>p.projection_source).filter(Boolean))];return sources.length?[...new Set(sources.map(s=>s.startsWith('espn_fallback')?'ESPN where we have no value':BASIS[s]||s.replaceAll('_',' ')))].join(', '):null}
export function weekGames(p){const s=p.schedule_context;return s?`${s.this_week?.games??'?'} games left this week · ${s.next_week?.games??'?'} next week`:'Weekly games not captured'}
export function gameText(game){
 if(game===undefined)return '?'
 if(!game)return 'No game'
 if(game.state==='in')return `Live · ${game.opponent||'?'}`
 if(game.state==='post')return `Final · ${game.opponent||'?'}`
 const time=Date.parse(game.start)
 return `${game.opponent||'?'}${Number.isFinite(time)?` ${new Date(time).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'}).replace(/\s?([AP])M$/i,(m,x)=>x.toLowerCase())}`:''}`
}
// ESPN proTeamId -> abbreviation, the team mark beside each lineup player (radar rows carry the id).
const PRO_TEAMS={1:'ATL',2:'BOS',3:'NOP',4:'CHI',5:'CLE',6:'DAL',7:'DEN',8:'DET',9:'GSW',10:'HOU',11:'IND',12:'LAC',13:'LAL',14:'MIA',15:'MIL',16:'MIN',17:'BKN',18:'NYK',19:'ORL',20:'PHI',21:'PHX',22:'POR',23:'SAC',24:'SAS',25:'OKC',26:'UTA',27:'WAS',28:'TOR',29:'MEM',30:'CHA'}
export const proTeam=p=>PRO_TEAMS[p?.team]||null
// One short line under a lineup player: team mark, opponent and the game's state.
export function gameLine(p){
 const team=proTeam(p),g=p.game
 if(g===undefined)return team||''
 if(!g)return [team,'No game'].filter(Boolean).join(' · ')
 const time=Date.parse(g.start),when=g.state==='in'?(g.detail||'Live').replace(/^(\d+:\d+) - (\d)\D*$/,'Q$2 $1'):g.state==='post'?'Final':Number.isFinite(time)?new Date(time).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'}).replace(/\s?([AP])M$/i,(m,x)=>x.toLowerCase()):''
 return [`${team?`${team} `:''}vs ${g.opponent||'?'}`,when].filter(Boolean).join(' · ')
}
// Today's bar: ESPN points once the game starts (scored), the engine's pregame projection before tip
// (projected); null with no game or when out.
export function todayBar(p){
 const live=['in','post'].includes(p.game?.state),plays=playsToday(p),projection=plays&&Number.isFinite(p.today_projection)?p.today_projection:null
 return {value:live?p.today_points:projection,scored:live,projection}
}
// The engine's plan told as people: each start paired with the starter it replaces (the sit leaving
// the slot the start takes, else the weakest sit left), then slot-only moves. Gain is pregame points
// today; no game or out counts 0.
// Players split into who starts, who sits with a game, and who has no game or cannot play.
export function lineupStory(v){
 const byName=new Map(v.players.map(p=>[p.name,p])),pregame=p=>p&&playsToday(p)&&Number.isFinite(p.today_projection)?p.today_projection:0
 const side=recs=>recs.map(r=>({...r,player:byName.get(r.name)||null}))
 const starts=side(v.start).sort((a,b)=>pregame(b.player)-pregame(a.player)),sits=side(v.sit).sort((a,b)=>pregame(a.player)-pregame(b.player))
 const open=[...sits],pairs=starts.map(start=>{const i=open.findIndex(r=>r.from===start.to);return [start,open.splice(i<0?0:i,1)[0]||null]})
 const changes=[...pairs,...open.map(sit=>[null,sit])].map(([start,sit])=>({start,sit,gain:pregame(start?.player)-pregame(sit?.player),locked:[start,sit].some(r=>r&&r.actionable===false)}))
 const paired=new Set([...v.start,...v.sit]),moves=side((v.recommendations||[]).filter(r=>!paired.has(r)))
 const bars=v.players.map(todayBar),high=Math.max(1,...bars.flatMap(b=>[b.value,b.projection]).filter(Number.isFinite))
 return {changes,moves,high,gain:changes.reduce((sum,c)=>sum+c.gain,0),starting:v.players.filter(p=>p.starter),bench:v.players.filter(p=>!p.starter&&playsToday(p)),idle:v.players.filter(p=>!p.starter&&!playsToday(p))}
}
