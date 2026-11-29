import React,{useState} from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {seasonTeams,privateSeason,seasonShadows} from './season-view.js'
import {Card,SectionHead,Loading,Blocked,number,Capture} from './ui'
import {SheetRow} from './ui/Sheet'
const pct=v=>Number.isFinite(v)?`${v>0&&v<1?'<1':Math.round(v)}%`:'—'

function SeasonTable({teams,live,rangeLabel}) {
 return <div className="cs-table-wrap"><table className="cs-table cs-season"><thead><tr><th>Team</th><th>W–L</th><th>Expected wins</th>{rangeLabel&&<th title={rangeLabel}>80% wins range</th>}<th title="Finish odds, 1st to last; bar marks the playoff cut">Finish</th><th>Playoffs</th><th>Title</th><th title="Chance to finish last">Last</th></tr></thead><tbody>{teams.map(t=><tr className={t.id===live.our_team_id?'cs-ours':''} key={t.id}><th scope="row">{t.name}</th><td>{t.record_now?.slice(0,2).join('–')||'—'}</td><td>{number(t.expected_wins)}</td>{rangeLabel&&<td title={rangeLabel}>{t.wins_range_80.map(number).join('–')}</td>}<td><span className="cs-placement" role="img" aria-label={t.place_pct.map((p,i)=>`${i+1}: ${pct(p)}`).join(', ')}>{t.place_pct.map((p,i)=><React.Fragment key={i}>{i===(live.playoff_teams||4)&&<b className="cs-cut"/>}<i title={`${i+1}: ${pct(p)}`} style={{opacity:Math.max(.08,p/Math.max(1,...t.place_pct))}}/></React.Fragment>)}</span></td><td>{pct(t.playoff_pct)}</td><td>{pct(t.title_pct)}</td><td>{pct(t.place_pct?.at(-1))}</td></tr>)}</tbody></table></div>
}

// The card's table: record and the two odds a fan asks about; the full forecast opens in a sheet.
function PlayoffTable({teams,live}) {
 return <div className="cs-table-wrap"><table className="cs-table cs-season-short"><thead><tr><th>Team</th><th>Record</th><th title="Chance to make the playoffs">Playoffs</th><th title="Chance to win the title">Title</th><th title="Chance to finish last">Last</th></tr></thead><tbody>{teams.map(t=><tr className={t.id===live.our_team_id?'cs-ours':''} key={t.id}><th scope="row">{t.name}</th><td>{t.record_now?.slice(0,2).join('–')||'—'}</td><td>{pct(t.playoff_pct)}</td><td>{pct(t.title_pct)}</td><td>{pct(t.place_pct?.at(-1))}</td></tr>)}</tbody></table></div>
}

function FourWeek({four,teams}) {
 if(!four?.matchups?.length)return null
 const names=new Map(teams.map(t=>[t.id,t.name]))
 return <p className="cs-muted" title={four.matchups.map(m=>`Week ${m.week} vs ${names.get(m.opponent_id)||'?'}: ${pct(m.win_pct)}`).join('\n')}>Next {four.matchups.length} matchups: about {number(four.expected_wins)} wins for us</p>
}

function Shadows({forecast,ours}) {
 const view=seasonShadows(forecast)
 if(!view)return null
 return <div className="cs-sheetrows"><SheetRow title="Other forecasts" detail="Test only · not in any decision" sheetTitle="Season v3 shadows (eye test)"><p className="cs-muted">Playoff odds from saved alternatives. Not used in any decision; one league cannot tell them apart from season-v2.1.</p><div className="cs-table-wrap"><table className="cs-table"><thead><tr><th>Team</th><th>v2.1</th>{view.arms.map(a=><th key={a.arm} title={a.help}>{a.name}</th>)}</tr></thead><tbody>{view.rows.map(r=><tr key={r.id} className={r.id===ours?'cs-ours':''}><th scope="row">{r.name}</th><td>{pct(r.base)}</td>{r.arms.map((v,i)=><td key={i}>{pct(v)}</td>)}</tr>)}</tbody></table></div></SheetRow></div>
}

export function SeasonRaceContent({data,error}) {
 const [mode,setMode]=useState('balanced')
 const forecast=privateSeason(data,mode)
 const formPending=!!data?.form_evidence&&Object.values(data.form_evidence).every(weeks=>!weeks.length)
 const selector=!formPending&&<select className="cs-mode" aria-label="Form weighting" value={mode} onChange={e=>setMode(e.target.value)}><option value="balanced">Balanced</option><option value="projections">Projections</option><option value="hot">Hot hand</option></select>
 // Playoff and title odds lead; the forecast's name, its fallback note, the weighting choice and the full
// table (expected wins, range, finish odds) open in a sheet.
 return <Card><SectionHead title="Playoff chances"><span className="cs-head-meta"><span title={[data&&forecast.version,data?.estimated?.length&&`Recent-average fallback: ${data.estimated.join(', ')}`].filter(Boolean).join(' · ')||undefined}><Capture data={data} error={error} maxAge={21600000}/></span></span></SectionHead>{!data&&!error?<Loading/>:!forecast.teams.length?<Blocked reason={error||data?.error||'Season assessment not captured'}/>:<>{forecast.promoted&&<FourWeek four={forecast.fourWeek} teams={forecast.teams}/>}<PlayoffTable teams={forecast.teams} live={data}/><div className="cs-sheetrows"><SheetRow title="Full table" detail="Expected wins, likely range, finish odds" sheetTitle={`Full table · ${forecast.version}`}>{!forecast.promoted&&forecast.reason&&<p className="cs-muted">Season v1 fallback · {forecast.reason}</p>}{!forecast.promoted&&selector}<SeasonTable teams={forecast.teams} live={data} rangeLabel={forecast.rangeLabel}/></SheetRow></div>{forecast.promoted&&<Shadows forecast={data.forecast} ours={data.our_team_id}/>}{forecast.promoted&&<div className="cs-sheetrows"><SheetRow title="Older forecast" detail="The one before this, by weighting" sheetTitle="Season v1 (previous)">{selector}<SeasonTable teams={seasonTeams(data,mode)} live={data}/></SheetRow></div>}</>}</Card>
}

export default function SeasonRace(){
 const {data,error}=useAnalyticsFeed('/api/season')
 return <SeasonRaceContent data={data} error={error}/>
}
