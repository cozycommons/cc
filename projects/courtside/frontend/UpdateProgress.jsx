import React,{useEffect,useRef} from 'react'
import {analyticsFeed} from './analytics-feed.js'
import {useAnalyticsFeed} from './useAnalyticsFeed'

const ODDS=['/api/simulation','Matchup odds']
const VIEWS={
 Home:[['/api/radar','Roster and pickups'],ODDS],
 Plan:[['/api/plan','Weekly plan']],
 League:[['/api/field','Standings and activity'],ODDS,['/api/season','Playoff forecast']],
 Matchup:[ODDS],
}
const STAGE={capturing:'collecting data',queued:'waiting to rebuild',building:'rebuilding'}

export function UpdateProgressView({view,data}) {
 const active=(VIEWS[view]||[]).filter(([route])=>STAGE[data?.[route]?.stage])
 if(!active.length)return null
 return <div className="cs-update-progress" role="status">
  {active.map(([route,label])=><span key={route}>{label} · {STAGE[data[route].stage]}</span>)}
 </div>
}

export default function UpdateProgress({view}) {
 const {data}=useAnalyticsFeed('/api/update-progress')
 const previous=useRef(null)
 useEffect(()=>{
  if(!data)return
  if(previous.current){
   for(const [route,{publication}] of Object.entries(data)){
    if(publication!=null&&publication!==previous.current[route]?.publication)analyticsFeed(route).refreshObserved()
   }
  }
  previous.current=data
 },[data])
 return <UpdateProgressView view={view} data={data}/>
}
