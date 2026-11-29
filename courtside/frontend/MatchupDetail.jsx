import React,{useEffect,useRef,useState} from 'react'
import {SwingList} from './Swings'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {leagueMatchupData,forecastRead} from './matchup-navigation.js'
import {estimateTimeline} from './week-view.js'
import {ownMatchupTeams} from './league-view.js'
import {winPercentages,signedFantasy} from './analytics-format.js'
import {dailyView,scoreRows} from './home-view.js'
import {shortName} from './ui/state.js'
import {Card,SectionHead,Stat,TeamLogo,PlayerChip,Capture,ModelTag,Loading,Blocked,OddsBar,WinChart,ScorePath,DayBars,number} from './ui'
import {Updated} from './Updated'
import StreamingForecast from './StreamingForecast'
import LiveRotation from './LiveRotation'
import {streamingOdds} from './streaming-view.js'
export const manager=team=>team?.manager_first||team?.manager||''
// The hero's numbers, shared with Home's pinned score bar so both read the same odds.
export function heroOdds(data){const teams=ownMatchupTeams(data),last=data.days?.at(-1),chance=last?.chance,outlook=[...new Map([...(data.days||[]),...(data.performance||[])].map(d=>[d.date,d])).values()],final=outlook.length>0&&outlook.every(d=>d.state==='final');return {teams,last,chance,outlook,final,pct:winPercentages(chance,final)}}
// you: Home's Today card. Its score marks itself on screen, so the header's score chip steps aside while it shows;
// children (Today's move) sit right under the score, before the streams estimate.
export function Hero({data,publicBasis=false,freshness,title='Odds',model=true,refresh=null,you=false,children=null}){
 const scoreRef=useRef(null)
 useEffect(()=>{
  const el=scoreRef.current,root=document.documentElement
  if(!you||!el||typeof IntersectionObserver!=='function')return
  const seen=new IntersectionObserver(([e])=>root.toggleAttribute('data-score-on-screen',e.isIntersecting))
  seen.observe(el)
  return()=>{seen.disconnect();root.removeAttribute('data-score-on-screen')}
 },[you])
 const {teams,last,chance,outlook,final,pct}=heroOdds(data),v2=!publicBasis&&data.version==='scenario-v2',stream=publicBasis?null:streamingOdds(data.streaming,final)
 return <><SectionHead title={title}><span className="cs-head-note"><Updated/>{refresh}{model&&<ModelTag label={v2?'v2':'v1'} full={v2?'Courtside v2 (health-adjusted)':'public v1 basis'}/>}</span></SectionHead><div className="cs-matchup" ref={scoreRef}>{teams.map((team,side)=><div key={side} className={`cs-team cs-side-${side}`}><TeamLogo team={team}/><div className="cs-team-name"><b>{team.name}</b>{manager(team)&&<small>{manager(team)}</small>}<div className="cs-win"><strong>{pct[side]}</strong><small title="Projected final score">Ends ~{number(side?last?.theirs:last?.ours)}</small>{stream&&<small className="cs-stream-odds" title="With streaming: streaming-v1 estimate, unproven">{stream[side]} with streams</small>}</div></div><Stat hero value={number(data.scores?.[side])}/></div>)}</div><OddsBar teams={teams} chance={chance} final={final}/><div className="cs-card-line"><span>{forecastRead({teams,scores:data.scores,totals:[last?.ours,last?.theirs],chance,days:outlook,you})}</span>{freshness}</div>{!publicBasis&&<LiveRotation data={data}/>}{children}{!publicBasis&&<StreamingForecast data={data}/>}</>
}
export function Daily({data,publicBasis=false,selectedDate,onSelect}){const days=(data?.performance||[]).filter(d=>d.state!=='projected'),today=days.find(d=>d.date===data?.date),yesterday=days.findLast(d=>d.state==='final'&&d.date<data?.date),[localDate,setLocalDate]=useState(null),selected=selectedDate??localDate,day=selected?days.find(d=>d.date===selected):(today||yesterday),setSelected=date=>{setLocalDate(date);onSelect?.(date)}
 const teams=data?ownMatchupTeams(data):[{name:'You'},{name:'Opponent'}]
 return <Card><SectionHead title={day&&day.date!==data?.date?(day===yesterday?'Yesterday':'Day'):'Today'} detail={day?.date&&<span title="Actual, then difference from expected">{day.date.slice(5).replace('-','/')}</span>}>{yesterday&&today&&<div className="cs-tabs"><button aria-pressed={day===yesterday} onClick={()=>setSelected(yesterday.date)}>Yesterday</button><button aria-pressed={day===today} onClick={()=>setSelected(today.date)}>Today</button></div>}</SectionHead>{!data?<Loading/>:!day?<Blocked reason="Daily results not captured"/>:<div className="cs-daily-teams">{teams.map((t,side)=>{const v=dailyView(day,side),scale=Math.max(1,...v.swings.map(p=>Math.abs(p.delta))),gap=Number.isFinite(v.actual)&&Number.isFinite(v.expected)?v.actual-v.expected:null;return <div key={side}><div className="cs-daily-name" title={`Actual ${number(v.actual)} · Expected ${number(v.expected)}${publicBasis?'':` · Games ${v.games}/${v.available}`}`}><TeamLogo team={t}/><strong>{number(v.actual)}</strong>{gap!==null&&<b className={gap<0?'cs-down':'cs-up'}>{signedFantasy(gap)}</b>}</div><div className="cs-swings">{v.swings.map(p=><details key={p.id}><summary><PlayerChip player={p} label={shortName(p.name)}/><span className="cs-delta-bar"><i style={{width:`${Math.abs(p.delta)/scale*50}%`,left:p.delta<0?`${50-Math.abs(p.delta)/scale*50}%`:'50%',background:p.delta<0?'var(--cs-danger)':'var(--cs-success)'}}/></span><b>{signedFantasy(p.delta)}</b></summary><span>{number(p.actual)} actual / {number(p.pregame_expected??p.expected)} expected</span></details>)}</div>{v.zeros.length>0&&<div className="cs-zeros">{v.zeros.map(p=><details key={p.id}><summary><PlayerChip player={p} label={shortName(p.name)} detail={p.reason==='ir'&&p.injury!=='INJURY_RESERVE'?'IR':''}/><b>{number(p.actual)}</b></summary><span>{p.name} · {p.injury||'UNKNOWN'}{p.reason==='ir'?' · IR':''}{p.reason==='ir'&&['ACTIVE','DAY_TO_DAY'].includes(p.injury)?' · Healthy IR conflict':''}</span></details>)}</div>}{!v.swings.length&&!v.zeros.length&&<span className="cs-muted">—</span>}</div>})}</div>}</Card>
}
export function Charts({data,selected,onSelect}){const teams=ownMatchupTeams(data),final=!!data.days?.length&&data.days.every(d=>d.state==='final');return <><div className="cs-grid"><Card><SectionHead title="Trend"/><WinChart trend={estimateTimeline(data)} teams={teams} final={final} swings={data.swings}/>{data.swings&&<SwingList swings={data.swings}/>}</Card><Card><SectionHead title="Score"/><ScorePath rows={scoreRows(data.performance,data.days)} teams={teams}/></Card></div><Card><SectionHead title="Days" detail="Actual / pregame projection"/><DayBars rows={data.performance} forecastRows={data.days} teams={teams} selected={selected} onSelect={onSelect}/></Card></>}
export function MatchupContent({week,matchupKey,data,error}){const [selected,setSelected]=useState(null),entry=data?.league?.find(e=>`${e.home.id}-${e.away.id}`===matchupKey),own=!!entry?.ours&&!!data.days?.length&&Number(data.matchup_id)===Number(week),matchup=data&&(own?data:leagueMatchupData(data,week,matchupKey));if(!matchup)return <Card><a className="cs-back" href="#/league">← League</a>{!data&&!error?<Loading/>:<Blocked reason={error||'Matchup unavailable'}/>}</Card>;return <><a className="cs-back" href={own?'#/home':'#/league'}>{own?'← Home':'← League'}</a><Card><Hero data={matchup} publicBasis={matchup.version!=='scenario-v2'} freshness={<Capture data={data} error={error}/>}/></Card><Daily data={matchup} publicBasis={!own} selectedDate={selected} onSelect={setSelected}/><Charts data={matchup} selected={selected} onSelect={setSelected}/></>}
export default function MatchupDetail(props){const feed=useAnalyticsFeed('/api/simulation');return <MatchupContent {...props} {...feed}/>}
