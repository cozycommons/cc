export function validTrend(trend){return (Array.isArray(trend)?trend:[]).filter(p=>p&&Number.isFinite(p.time)&&Number.isFinite(p.chance)&&p.chance>=0&&p.chance<=100).sort((a,b)=>a.time-b.time)}
// Display only: preserve marked captures in addition to the time buckets.
// Keep the last capture of each time bucket so the line reads as a trend; the newest point always survives.
export function thinTrend(trend,limit=48,keep=[]){if(trend.length<=limit)return trend;const start=trend[0].time,span=Math.max(1,trend.at(-1).time-start),buckets=new Map();for(const p of trend)buckets.set(Math.min(limit-1,Math.floor((p.time-start)/span*limit)),p);const selected=new Set([trend[0],...buckets.values(),...keep]);return trend.filter(p=>selected.has(p))}
export function pathReady(rows){return Array.isArray(rows)&&['ours','theirs'].some(key=>rows.some((row,i)=>i>0&&Number.isFinite(row?.[key])&&Number.isFinite(rows[i-1]?.[key])))}
export function ageText(age){return age<1?'now':age<60?`${age}m ago`:age<2880?`${Math.floor(age/60)}h ago`:`${Math.floor(age/1440)}d ago`}
const STATUS={ACTIVE:'',DAY_TO_DAY:'DTD',OUT:'Out',INJURY_RESERVE:'IR',SUSPENSION:'Susp.',UNKNOWN:'?'}
export const statusLabel=status=>STATUS[status]??String(status||'?').replaceAll('_',' ').toLowerCase()
export const shortName=name=>{const parts=String(name||'').split(' ');return parts.length>1?`${parts[0][0]}. ${parts.slice(1).join(' ')}`:name}
// Clocks read in the viewer's zone: the phone may not be in Pacific. Pacific stays only where a day must
// match the backend's Pacific days (pacificDate, ptDay).
const PACIFIC='America/Los_Angeles',localDay=t=>new Date(t).toLocaleDateString('en-US')
// Earlier days add the date so a week-old note never reads as today.
export function clockText(time,now=Date.now()){if(!Number.isFinite(time))return 'Unverified';const t=new Date(time).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'});return localDay(time)===localDay(now)?t:`${new Date(time).toLocaleDateString('en-US',{month:'short',day:'numeric'})}, ${t}`}
// Deadlines add the Pacific clock when the viewer is elsewhere: " (4:00 PM PT)", with the weekday if the day differs.
export function ptHint(value){
 const d=new Date(value),at=zone=>d.toLocaleString('en-US',{timeZone:zone,weekday:'short',hour:'numeric',minute:'2-digit'})
 if(!Number.isFinite(+d))return ''
 const local=at(),pt=at(PACIFIC);if(local===pt)return ''
 return ` (${local.slice(0,3)===pt.slice(0,3)?pt.slice(4):pt} PT)`
}
export const feedTime=data=>Date.parse(data?.captured_at||data?.as_of||data?.generated_at||data?.fetched_at)
// Overdue: the feed errored or says stale, or its fresh_until (its next scheduled refresh; else capture + maxAge) has passed.
export function overdue(data,error,{maxAge=900000,now=Date.now()}={}){if(error||data?.error||data?.stale||data?.stale_reason)return true;const at=feedTime(data),until=Date.parse(data?.fresh_until);if(!Number.isFinite(at)||at>now+60000)return true;return now>(Number.isFinite(until)?Math.max(until,at+maxAge):at+maxAge)}
// A touch scrubs the odds chart only after resting HOLD_MS within HOLD_SLOP px; a finger that moves
// first is a scroll or a swipe and stays the browser's. Mouse and pen scrub on hover as before.
export const HOLD_MS=250,HOLD_SLOP=10
export function holdScrub(scrub,{schedule=setTimeout,cancel=clearTimeout}={}){
 let start=null,timer=null,held=false
 const end=()=>{cancel(timer);start=null;held=false}
 return {
  down(x,y){end();start={x,y};timer=schedule(()=>{held=true;scrub(start.x)},HOLD_MS)},
  // True while the chart owns the drag, so the caller cancels the browser's pan.
  move(x,y){if(held){scrub(x);return true}if(start&&Math.hypot(x-start.x,y-start.y)>HOLD_SLOP)end();return false},
  end,
  get held(){return held},
 }
}
