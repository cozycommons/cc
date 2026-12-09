import React,{createContext,useContext,useEffect,useState} from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {ageText,clockText,feedTime,overdue} from './ui/state.js'
// Each page's feeds by the name the Updated line gives them. The older of Odds and Roster sets the Updated time; Lineup keeps its five-minute limit (no fresh_until).
const ODDS=['Odds','/api/simulation',900000],ROSTER=['Roster','/api/radar',900000]
// Every pager page lists the same number of feeds: the touch pager keeps one provider while the view changes,
// so a page with a different count changes the hook count and crashes (the Plan tab, 2026-11-08).
export const PAGE_FEEDS={Home:[ODDS,ROSTER,['Lineup','/api/today',300000]],Plan:[ODDS,ROSTER,['Plan','/api/plan',900000]],
 League:[ODDS,['League activity','/api/field',900000],['Season','/api/season',21600000]],
 Pundits:[ODDS,['Pundits','/api/pundits',3600000],['Feed','/api/pundit-feed',3600000]]}
const UpdatedContext=createContext(null)
// Views whose first card head shows Updated; elsewhere the time stays null so every Capture keeps its own.
const SHOWN=new Set(['Home','Matchup'])
// The page's status, for a Capture to skip a time the Updated line already shows.
export const useHeaderUpdated=()=>useContext(UpdatedContext)
// The oldest odds or roster capture; a feed is named only when its refresh is overdue, under failed when its last refresh errored.
// A feed with a request in flight is not named: an old capture that is being replaced is loading, not late (owner 2026-11-15).
export function updatedStatus(feeds,now=Date.now()){
 const captures=feeds.filter(f=>f.name==='Odds'||f.name==='Roster'),times=captures.map(f=>feedTime(f.data)).filter(Number.isFinite),late=feeds.filter(f=>(f.data||f.error)&&!f.refreshing&&overdue(f.data,f.error,{maxAge:f.maxAge,now}))
 return {time:times.length===captures.length&&times.length?Math.min(...times):null,late:late.filter(f=>!f.error).map(f=>f.name),failed:late.filter(f=>f.error).map(f=>f.name),now}
}
// A late capture adds its age to the same muted line ("Updated 11:57 PM · 2h old"); there is no separate late banner.
export function UpdatedView({time,now,late=[],label='Updated'}){if(!Number.isFinite(time))return null;const minutes=Math.max(0,Math.floor((now-time)/60000)),age=late.length?` · ${ageText(minutes).replace(' ago','')} old`:'';return <time className="cs-updated" dateTime={new Date(time).toISOString()} title={late.length?`Older than usual: ${late.join(', ')}`:undefined}>{label} {clockText(time,now)}{age}</time>}
// The header line is for failures only (red). Lateness is an age on the Updated time: an old capture on a quiet
// night is not an error (owner 2026-11-15: "stale reads seem like errors").
export function LateView({failed=[]}){return failed.length?<p className="cs-late" role="status"><span className="cs-late-failed">Couldn't refresh {failed.join(', ')}</span></p>:null}
// Mount once per view (key it by view): the feed list, and so the hook count, is fixed per view.
export function UpdatedProvider({view,children}){
 const sync=useAnalyticsFeed('/api/roster-sync'),feeds=(PAGE_FEEDS[view]||[ODDS,ROSTER]).map(([name,url,maxAge])=>({name,maxAge,...useAnalyticsFeed(url)})),[now,setNow]=useState(Date.now())
 useEffect(()=>{const id=setInterval(()=>setNow(Date.now()),30000);return()=>clearInterval(id)},[])
 const status=updatedStatus(feeds,now)
 if(sync.data?.error||sync.error||sync.data&&!sync.data.as_of||sync.data?.as_of&&now>Date.parse(sync.data.as_of)+360000){const list=status[sync.error?'failed':'late'];if(!list.includes('Roster'))list.push('Roster')}
 return <UpdatedContext.Provider value={SHOWN.has(view)?status:{...status,time:null}}>{children}</UpdatedContext.Provider>
}
export function Updated(){const status=useHeaderUpdated();return status?<UpdatedView {...status}/>:null}
export function Late(){const status=useHeaderUpdated();return status?<LateView late={status.late} failed={status.failed}/>:null}
