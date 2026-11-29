// Read-only Home diagnostics, using the same selection and freshness contracts as the cards.
import {overdue,feedTime} from './ui/state.js'
import {streamRows,streamSection,CLOSED} from './home-view.js'
import {blunderRows,waiverView} from './radar-view.js'
import {tradeMoveRows,tradeGate,packageId,tradeOddsScope,tradeDrivers} from './trades-view.js'
import {ptDay} from './autopilot-view.js'
export const HOME_ENDPOINTS=['watchdog','simulation','today','radar','breakouts','eye-test','autopilot','trades']
export function homeIntegrity(feeds,now=Date.now()){
 const issues=[],seen=new Set(),add=(endpoint,path,message,timestamp)=>{const key=`${endpoint}:${path}`;if(!message||seen.has(key))return;seen.add(key);const data=feeds[endpoint];issues.push({endpoint:`/api/${endpoint}`,path,message,timestamp:timestamp||data?.captured_at||data?.as_of||data?.generated_at||data?.fetched_at||null})}
 for(const endpoint of HOME_ENDPOINTS){const data=feeds[endpoint];if(!data){add(endpoint,'capture','Capture unavailable');continue}if(data.error)add(endpoint,'error',data.error)}
 for(const a of feeds.watchdog?.alerts||[])if(!a.resolved_at)add('watchdog',`alerts.${a.name}`,a.message,a.last_seen)
 for(const [endpoint,maxAge] of [['simulation',900000],['radar',900000],['today',300000]])if(overdue(feeds[endpoint],null,{now,maxAge}))add(endpoint,'freshness','Refresh late')
 const radar=feeds.radar,stream=streamRows(radar,now),lock=Date.parse(radar?.roster_deadline?.deadline),shown=streamSection(stream,null,lock<=now&&ptDay(lock)===ptDay(now)).shown
 if(shown){add('radar','pickup_planner',stream.blockedReason);if(!CLOSED.includes(stream.reason))add('radar','stream',stream.reason);for(const [i,c] of stream.rows.entries())if(!Number.isFinite(c.assessment?.chance_delta_pp))add('radar',`stream.${i}.odds`,c.assessment?.blocked_reason||'Matchup assessment not captured')}
 add('radar','blunders',blunderRows(radar,now).reason);add('radar','waivers',waiverView(radar,now).reason)
 const trades=feeds.trades
 if(trades?.stale)add('trades','freshness',trades.stale_reason||'Trade snapshot stale')
 if(trades?.incoming_error)add('trades','incoming_error',trades.incoming_error,trades.incoming_checked_at)
 const rows=tradeMoveRows(trades,now,{board:!trades?.stale&&!trades?.error,offers:!trades?.incoming_error}).rows
 const players=new Set()
 for(const row of rows.flatMap(r=>[r,...r.variants]))if(row.trade){const t=row.trade,key=packageId(t),gate=tradeGate(t);if(gate.label==='Blocked')add('trades',`${key}.gate`,gate.reason);if(tradeOddsScope(t)==='missing')add('trades',`${key}.odds`,'Playoff odds not checked');for(const p of [...t.give,...t.get])players.add(String(p.id))}
 // Only research actually rendered by the board or Trade search belongs to Home.
 for(const p of tradeDrivers(trades))players.add(String(p.id))
 for(const [id,note] of Object.entries(trades?.scouting||{}))if(players.has(id)&&(note.stale||now-Date.parse(note.researched_at)>604800000))add('trades',`scouting.${id}`,`Research refresh late: ${note.name}`,note.researched_at)
 for(const c of feeds.today?.conflicts||[])add('today',`conflict.${c.kind}.${c.player_id}`,c.message||c.kind)
 return {checked_at:new Date(now).toISOString(),score:issues.length,issues}
}
