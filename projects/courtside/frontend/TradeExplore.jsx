import React from 'react'
import {PlayerChip,number} from './ui'
import Evidence from './Evidence'
import {tradeDrivers} from './trades-view.js'
export default function TradeExplore({data}){if(!data)return null;return <><details><summary>Partners</summary><div className="cs-table-wrap"><table className="cs-table"><thead><tr><th>Team</th><th title="Playoff odds">{data.season_forecast?.label||'Season v1'} odds</th><th>Needs</th><th>Surplus</th></tr></thead><tbody>{data.partners?.map(p=><tr key={p.id}><td>{p.name}</td><td>{number(p.playoff_pct)}%</td><td>{p.need?.join(' · ')||'—'}</td><td>{p.surplus?.join(' · ')||'—'}</td></tr>)}</tbody></table></div></details>{tradeDrivers(data).length>0&&<details><summary>Drivers</summary>{tradeDrivers(data).map(p=><div key={p.id}><PlayerChip player={p}/><span>{p.count} ideas</span><Evidence player={p} notes={data.scouting}/></div>)}</details>}</>}
