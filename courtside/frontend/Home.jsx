import React from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {Card,SectionHead,Blocked,Loading} from './ui'
import {Hero} from './MatchupDetail'
import {matchupHref} from './matchup-navigation.js'
import {Lineup} from './Roster'
import Risks from './Risks'
import Moves from './Moves'
import {PlayerSheetProvider} from './PlayerSheet'
import Since from './Since'
import {useClock} from './Activity'
import Refresh from './Refresh'
import WatchdogAlerts from './WatchdogAlerts'
import {TodayCall} from './MoveStory'
function ownKey(data){const entry=data?.league?.find(e=>e.ours);return entry?`${entry.home.id}-${entry.away.id}`:null}
// One story: today's matchup and lineup, then what threatens it, then the moves that could beat holding.
// Capture times live once in the header (Updated), beside Refresh now; cards carry none. Any player row opens the player sheet.
export default function Home(){const sim=useAnalyticsFeed('/api/simulation'),today=useAnalyticsFeed('/api/today'),radar=useAnalyticsFeed('/api/radar'),sync=useAnalyticsFeed('/api/roster-sync'),breakouts=useAnalyticsFeed('/api/breakouts'),eye=useAnalyticsFeed('/api/eye-test'),autopilot=useAnalyticsFeed('/api/autopilot'),{data,error}=sim,key=ownKey(data),now=useClock()
 return <PlayerSheetProvider><Since simulation={data} today={today.data} runs={autopilot.data?.runs}/><Card className="cs-today">{data?.days?.length?<div><Hero data={data} title="Today" model={false} refresh={<Refresh/>} you>{radar.data&&<TodayCall radar={radar.data} simulation={data} eye={eye.data} rosterIds={sync.data?.roster_ids} now={now}/>}</Hero></div>:<><SectionHead title="Today"><span className="cs-head-note"><Refresh/></span></SectionHead>{!data&&!error?<Loading/>:<Blocked reason={error||data?.error||'Waiting for matchup capture'}/>}</>}{key&&<a className="cs-detail-link" href={matchupHref(data.matchup_id,key)}>Matchup detail →</a>}
 <Lineup today={today.data} todayError={today.error} radar={radar.data} radarError={radar.error} breakouts={breakouts.data} sim={data} eye={eye.data}/></Card>
 <WatchdogAlerts/>
 <Risks simulation={data} simulationError={error} radar={radar.data} radarError={radar.error} breakouts={breakouts.data} eye={eye.data} today={today.data} todayError={today.error} autopilot={autopilot}/>
 <Moves radar={radar.data} radarError={radar.error} breakouts={breakouts.data} eye={eye.data} autopilot={autopilot} simulation={data}/></PlayerSheetProvider>}
