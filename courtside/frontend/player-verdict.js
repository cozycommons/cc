// The player sheet's verdict: one word and up to three plain reasons, restated from decisions Home
// already makes. Nothing here decides. Precedence follows Home's story: a Moves row (This matchup
// first, its adds expire soonest; then Next 4 weeks), then health, today's lineup engine plan, and
// autopilot's hold list. Each verdict names its source row so the sheet can link to it. Eye-test
// lines only fill spare room and never pick the verdict. Drop and trade verdicts are the model's view.
import {streamRows,autopilotStep,CLOSED} from './home-view.js'
import {tradeMoveRows,packageId,tradeGate} from './trades-view.js'
import {ptDay} from './autopilot-view.js'
import {lineupView,lineupStory,rosterRows,playsToday,slotLabel,NOT_PLAYING} from './roster-view.js'
import {weekGrid} from './week-grid.js'
import {fantasy,signedFantasy,weekday,surnames,matchupName} from './analytics-format.js'
// Display tier only: a hold this far over autopilot's bar reads Core hold. The hold itself is the list's.
export const CORE_MARGIN=1.25
const ids=p=>String(p?.id??'')
const has=(players,id)=>(players||[]).some(p=>ids(p)===id)
const day=v=>{const d=new Date(typeof v==='number'?v:`${v}T12:00:00`);return Number.isFinite(+d)?d.toLocaleDateString('en-US',{month:'short',day:'numeric'}):null}
const one=v=>fantasy(v).replace(/\.0$/,'')
export const DROP_CAVEAT="Model's view, not an order · check trades first"
export const TRADE_CAVEAT="Model's view, not an order"
// DOM ids of the rows a verdict links to. Moves and Today render them; the sheet scrolls to them.
export const rowId={
 stream:(adds,drops)=>`cs-mv-stream-${adds.map(ids).join('-')}-${drops.map(ids).join('-')}`,
 trade:row=>`cs-mv-trade-${packageId(row).replace(/[^0-9a-z]+/gi,'-')}`,
 offer:offer=>`cs-mv-offer-${offer.id}`,plan:key=>`cs-plan-${String(key).replace(/[^0-9a-z]+/gi,'-')}`,hold:'cs-mv-hold',pool:'cs-mv-pool',todayMove:'cs-today-move',lineup:'cs-lineup',autopilot:'cs-ap-line'}
// Moves' This matchup rows, exactly as StreamMoves selects them; a feed error hides them there too.
// closed: an ordinary closed state (lock, no adds); any other reason leaves the swaps unknown.
function streamRow(radar,id,now,error){
 if(error)return {unknown:true,rows:0}
 const result=streamRows(radar,now),through=radar?.pickup_assessment?.matchup_through||radar?.add_plan?.matchup_through
 for(const c of result.rows){const adds=c.adds||[c.add],drops=c.drops||[c.drop],side=has(adds,id)?'add':has(drops,id)?'drop':null
  if(side)return {side,adds,drops,points:result.shadow?c.matchup_gain:c.assessment?.points_delta,basis:result.shadow?'pts (schedule-swap-v2)':'pts (Courtside v2)',chance:c.assessment?.chance_delta_pp,forecast:c.assessment?.forecast_version,through}}
 return {closed:CLOSED.includes(result.reason)?result.reason:null,unknown:!!result.reason&&!CLOSED.includes(result.reason),rows:result.rows.length}
}
// Moves' Next 4 weeks rows (leads, then the variants under them), with TradeMoves' own blocked rules.
// top: the player is in Moves' first trade row itself; only that row, and only when it says go
// (a passing gate, or an offer not marked Decline), makes him the Trade chip or a Trade target.
function tradeRow(trades,id,now,error){
 if(!trades||error)return null
 const {rows}=tradeMoveRows(trades,now,{board:!trades.error&&!trades.stale,offers:!trades.incoming_error})
 for(const r of rows.flatMap(r=>[r,...r.variants])){const t=r.offer||r.trade,side=has(t.give,id)?'give':has(t.get,id)?'get':null
  if(!side)continue
  const gate=r.offer?(r.offer.verdict==='decline'?r.offer.verdictLabel||'Decline':null):tradeGate(r.trade).label==='Pass'?null:tradeGate(r.trade).label
  return {side,row:t,offer:!!r.offer,ours:r.ours,gate,top:r===rows[0]&&!gate&&r.ours>0,link:r.offer?rowId.offer(r.offer):rowId.trade(r.trade)}}
 return null
}
function tradeLine(t,id,teams){
 const partner=(teams||[]).find(x=>x.id===t.row.partner_team_id)?.name||t.row.partner_team_name
 const what=t.side==='give'?`Give ${surnames(t.row.give)} for ${surnames(t.row.get)}`:`Get ${surnames(t.row.get)} for ${surnames(t.row.give)}`
 return `${t.offer?'Pending offer: ':''}${what}, ${signedFantasy(t.ours)} pts/wk (Courtside)${t.gate?` · ${t.gate}`:''}${partner?` · ${partner}`:''}`
}
function streamLine(s){
 const other=s.side==='add'?`add for ${surnames(s.drops)}`:`drop for ${surnames(s.adds)}`
 return `This matchup: ${other}, ${signedFantasy(s.points)} ${s.basis}${s.through?` through ${weekday(s.through)}`:''}`
}
const chanceLine=s=>Number.isFinite(s.chance)?`Win chance ${signedFantasy(s.chance)} pp (${matchupName(s.forecast)})`:null
// Autopilot holds a player who clears the bar without pundit evidence; a pundit take only adds holds.
function holdLine(h,hold){
 if(!h||!hold)return null
 const v=one(h.value),b=one(hold.bar),plain=hold.bar_without_pundit
 if(!h.hold)return `${v}/game, under the ${b} hold bar`
 if(h.pin)return `Pinned hold (${v}/game)`
 if(h.pundit)return `Pundit hold; ${v}/game is under the ${b} bar`
 const what=h.basis==='return'?'Return value ':''
 if(h.value>=hold.bar||!Number.isFinite(plain))return `${what}${v}/game vs ${b} hold bar`
 // Autopilot compared its pundit-free value here, which this list does not carry; say which bar held him.
 return `${what}${v}/game; held on the pundit-free bar (${one(plain)})`
}
// The headline matchup forecast's credited lineup over the games he has left this matchup (the week grid's hollow dots).
function weekLine(sim,player,today){
 if(!Number.isFinite(player?.team))return null
 const g=weekGrid(sim,[player],{today}),cells=g?.rows[0]?.cells.filter(c=>c==='start'||c==='bench')
 if(!cells)return null
 const starts=cells.filter(c=>c==='start').length
 return cells.length?`Starts ${starts} of ${cells.length} left (${matchupName(sim?.forecast_version)})`:'No games left this matchup'
}
function eyeLine(eye,id){
 const t=eye?.players?.[id]?.minutes_trend
 if(!t||!Number.isFinite(t.minutes)||!Number.isFinite(t.espn_minutes)||Math.abs(t.minutes-t.espn_minutes)<2)return null
 return `Minutes ${t.minutes>t.espn_minutes?'up':'down'}: ${one(t.espn_minutes)} ESPN → ${one(t.minutes)} trend (eye test)`
}
// errors: feed errors by name (radar, trades, autopilot, today). Moves hides a row its feed failed on,
// so the verdict treats that source as unknown even while cached data remains.
export function playerVerdict(player,{today,radar,simulation,eye,autopilot,trades,errors={},now=Date.now()}={}){
 const id=ids(player),bar=errors.autopilot?null:autopilot?.hold_bar,h=(bar?.players||[]).find(p=>ids(p)===id)
 const lineup=lineupView(today,rosterRows(radar,null)),mine=lineup.players.find(p=>ids(p)===id)
 const card=[...(radar?.roster_review||[]),...(radar?.available||[])].find(p=>ids(p)===id)||{}
 // Today's ESPN roster (or radar's, without it) owns membership; the hold list only fills in when neither loaded.
 const ours=!!mine||!!h&&!lineup.players.length
 const run=errors.autopilot?null:autopilotStep(autopilot?.runs,radar?.date),acted=run&&['shadow_swap','swapped'].includes(run.status)
 const step=acted&&(ids(run.step.add)===id?'add':ids(run.step.drop)===id?'drop':null)
 // A free agent the radar capture missed still counts when autopilot's fresher pool names him.
 const pool=!ours&&((radar?.available||[]).find(p=>ids(p)===id&&p.on_team===0)||((step==='add'||has(bar?.replacement?.players,id))&&{status:'FREEAGENT'}))
 const health=mine?.health||card.health_context?.status||card.injury||h?.injury||player?.health||player?.injury||'UNKNOWN'
 const stream=streamRow(radar,id,now,errors.radar),trade=tradeRow(trades,id,now,errors.trades)
 // Sources that could not answer: their decision is unknown, not absent.
 const unknown=[(!trades||trades.error||trades.stale||errors.trades)&&'trades',!bar&&'hold list',stream.unknown&&'stream swaps'].filter(Boolean)
 const stepLine=step&&`Autopilot ${run.status==='swapped'?'submitted':'shadow'}: ${step==='add'?`add for ${surnames([run.step.drop])}`:`drop for ${surnames([run.step.add])}`}${Number.isFinite(run.gain?.step)?`, ${signedFantasy(run.gain.step)} pts (add-path-v1)`:''}${run.status==='swapped'?'':', not submitted'}`
 const back=simulation?.injury_returns?.[id]?.first_back||card.injury_report?.return_date||null
 const out=NOT_PLAYING.includes(health),injury=out?`${health==='SUSPENSION'?'Suspended':'Out'}${back?` · back ${day(back)} (provisional)`:' · return date unknown'}`:null
 const done=(verdict,tone,source,why,{link=null,caveat=null}={})=>{
  const lines=[...new Set(why.filter(Boolean))].slice(0,3),eyeNote=lines.length<3?eyeLine(eye,id):null
  return {verdict,tone,source,why:eyeNote?[...lines,eyeNote]:lines,caveat,link,unknown}
 }
 const streamLink=s=>({label:'Moves · Other estimates',target:rowId.stream(s.adds,s.drops)})
 const tradeLink=t=>({label:'Moves · Next 4 weeks',target:t.link})
 const holdLink={label:'Moves · Players we keep',target:rowId.hold}
 if(ours){
  const week=weekLine(simulation,{...card,...mine,team:mine?.team??card.team},today?.date)
  // The pickup planner does not read autopilot's hold list; a held player it would drop stays a hold.
  if(stream.side==='drop'&&h?.hold)return done('Hold','home','hold',[holdLine(h,bar),`${streamLine(stream)}; the planner ignores holds`],{link:streamLink(stream)})
  if(stream.side==='drop')return done('Drop candidate','danger','stream',[streamLine(stream),chanceLine(stream),trade?.side==='give'?`Also in a trade: ${signedFantasy(trade.ours)} pts/wk (Courtside)`:holdLine(h,bar)],{link:streamLink(stream),caveat:DROP_CAVEAT})
  const traded=trade?.side==='give'?tradeLine(trade,id,radar?.teams):null
  if(trade?.side==='give'&&trade.top)return done('Trade chip','away','trade',[traded,injury||holdLine(h,bar),stepLine,week],{link:tradeLink(trade),caveat:TRADE_CAVEAT})
  // The chip carries the date; the reason says how firm it is.
  if(out)return done(back?`Injured · back ${day(back)}`:'Injured','danger','injury',[back?'Return date provisional (ESPN injury feed)':'Return date unknown',holdLine(h,bar),stepLine,traded],{link:h?holdLink:null,caveat:h&&!h.hold?DROP_CAVEAT:null})
  // Today's engine plan, only while it can still be applied; a locked or finished plan is history.
  // Only a current, successful capture counts: TodayFeed keeps cached recommendations after a failure.
  const current=today&&!today.complete&&!today.stale&&!today.error&&!errors.today&&today.date===ptDay(now)
  const story=current?lineupStory(lineup):null,change=story?.changes.find(c=>!c.locked&&[c.start,c.sit].some(r=>ids(r?.player)===id))
  const lineupLink={label:'Today · Lineup',target:rowId.lineup}
  if(change){const starting=ids(change.start?.player)===id,mate=starting?change.sit:change.start,proj=Number.isFinite(mine?.today_projection)&&playsToday(mine)?`, ${one(mine.today_projection)} pts projected today`:''
   const text=starting?`Lineup engine: start at ${slotLabel(change.start.to)}${mate?` over ${surnames([mate])}`:''}${proj}`:`Lineup engine: sit${mate?` for ${surnames([mate])}`:''}${proj}`
   return done(starting?'Start today':'Sit today',starting?'home':'muted','lineup',[text,holdLine(h,bar),week],{link:lineupLink})}
  if(mine&&!mine.starter&&playsToday(mine)&&mine.game?.state==='pre'&&mine.target==='BENCH'&&current)
   return done('Sit today','muted','lineup',[`Lineup engine benches him today${Number.isFinite(mine.today_projection)?`: ${one(mine.today_projection)} pts projected, below the starters`:''}`,holdLine(h,bar),week],{link:lineupLink})
  if(h&&!h.hold)return done('Drop candidate','danger','hold',[holdLine(h,bar),stepLine,traded,week],{link:holdLink,caveat:DROP_CAVEAT})
  if(h)return done(h.pin||h.value>=bar.bar*CORE_MARGIN?'Core hold':'Hold',h.pin||h.value>=bar.bar*CORE_MARGIN?'success':'home','hold',[holdLine(h,bar),traded,week,health==='DAY_TO_DAY'?'Day-to-day':null],{link:holdLink})
  return done('No move','muted','none',[autopilot?"Not on autopilot's hold list yet":'Hold list unavailable',week])
 }
 if(pool){
  const poolLink={label:'Moves · Free agents',target:rowId.pool}
  if(stream.side==='add')return done('Stream add','success','stream',[streamLine(stream),chanceLine(stream)],{link:streamLink(stream),caveat:DROP_CAVEAT})
  if(step==='add')return done('Watch','muted','autopilot',[stepLine,stream.closed?`No Moves row: ${stream.closed.toLowerCase()}`:'No Moves row is this swap'],{link:{label:'Risks · Autopilot',target:rowId.autopilot}})
  if(pool.status!=='FREEAGENT')return done('Watch','muted','pool',[`On waivers${pool.waiver_date?` until ${day(pool.waiver_date)}`:''}; no claims from here`,injury],{link:poolLink})
  const v2=rosterRows(radar,null,true).find(p=>ids(p)===id)?.v2,fact=injury||(Number.isFinite(v2)?`Courtside v2 ${one(v2)} pts/game`:null)
  const replacement=(bar?.replacement?.players||[]).find(p=>ids(p)===id)
  const barLine=replacement&&`Top free agent, but ${one(replacement.value)}/game is under the ${one(bar.bar)} hold bar`
  if(stream.closed)return done('No move','muted','none',[`Adds closed: ${stream.closed.toLowerCase()}`,barLine,fact],{link:poolLink})
  if(stream.unknown)return done('No move','muted','none',['Stream swaps unavailable',barLine,fact],{link:poolLink})
  // ESPN-projection planner only; form-v1 rows in Moves are a separate, unproven basis.
  return done('No projection add','muted','stream',[stream.rows?'No This matchup swap uses him on ESPN projections':'No swap beats holding on ESPN projections',barLine,fact],{link:poolLink})
 }
 if(trade?.side==='get'&&!trade.gate&&trade.ours>0)return done('Trade target','away','trade',[tradeLine(trade,id,radar?.teams),injury],{link:tradeLink(trade),caveat:TRADE_CAVEAT})
 return done('No move','muted','none',[trade?.side==='get'?tradeLine(trade,id,radar?.teams):radar?'On another roster; no trade row gets him':'Roster not captured',injury],{link:trade?tradeLink(trade):null})
}
