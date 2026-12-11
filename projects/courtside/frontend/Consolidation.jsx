import React from 'react'
import {number} from './ui'
import {signedFantasy} from './analytics-format.js'
import {shownPackages} from './trades-view.js'

const names = players => players.map(p => p.name).join(' + ')
const odds = value => value ? `${number(value.before)}% → ${number(value.after)}%` : 'Unavailable'
const how = acquired => acquired?.round ? `R${acquired.round} #${acquired.pick}`
  : ({add: 'pickup', draft: 'drafted', trade: 'traded for'})[acquired?.how] || 'unknown'
const points = value => `${number(value.before)} → ${number(value.after)} (${signedFantasy(value.gain)})`

export function ConsolidationPackage({row}) {
  if (!row) return null
  if (row.error) return <small>{row.error}</small>
  return <>
    <div className="cs-table-wrap"><table className="cs-table">
      <thead><tr><th>Team</th><th>4-week Courtside FPTS</th><th>4-week ESPN Δ</th>
        <th>4-week perceived Δ</th><th>FPTS Δ through March</th><th>Playoffs</th><th>Title</th></tr></thead>
      <tbody>{row.teams.map(t => <tr key={t.id}>
        <td><b>{t.name}</b>{t.cuts.length > 0 && <div><small>Cut {t.cuts.join(', ')}</small></div>}
          {(t.stream_before || t.stream_after) && <div><small>Stream {t.stream_before || 'no add'} → {t.stream_after || 'no add'} · {signedFantasy(t.stream_fpts_after - t.stream_fpts_before)} FPTS</small></div>}</td>
        <td>{points(t.four_week.private)}</td><td>{signedFantasy(t.four_week.public.gain)}</td>
        <td>{signedFantasy(t.four_week.perceived.gain)}</td><td>{signedFantasy(t.through_march_gain)}</td>
        <td>{odds(t.odds?.playoff_pct)}</td><td>{odds(t.odds?.title_pct)}</td>
      </tr>)}</tbody>
    </table></div>
    <div><small>Partner need filled {Object.entries(row.need_filled).map(([slot, n]) => `${slot} +${n} starts`).join(', ') || 'none'}</small></div>
    {row.brand.map(p => <div key={p.id}><small>Brand star · {p.name} · {p.sell_reasons.join(', ') || 'Long shot'}</small></div>)}
    <div><small>Market read · partner {signedFantasy(row.teams[row.teams.length - 1].four_week.perceived.gain)} on recent form</small></div>
    <div><small>Draft capital · send {row.give.map(p => how(p.acquired)).join(' + ')} · get {row.get.map(p => how(p.acquired)).join(' + ')}</small></div>
    {(row.sends || []).map(p => <div key={p.id}><small>We send {p.name} · {how(p.acquired)} · {p.basis === 'market' ? 'market' : 'ESPN'} {number(p.ppg ?? p.espn_ppg)}/g vs best free agent {p.free_agent || 'none'} {number(p.free_agent_ppg ?? p.free_agent_espn_ppg)}/g{p.wire_level ? ' · wire-level' : ''}</small></div>)}
  </>
}

const key=row=>`${names(row.give)}:${names(row.get)}`

export function ConsolidationBoard({lens, onExplore}) {
  if (!lens) return null
  const rows = shownPackages(lens)
  const packageRow = row => <details key={key(row)}>
    <summary>{names(row.give)} → {names(row.get)} · {row.teams[1].name} · {signedFantasy(row.teams[0].four_week.private.gain)} FPTS</summary>
    <ConsolidationPackage row={row}/>
    {onExplore(row)}
  </details>
  return <details><summary>Two-for-one packages · unproven</summary>
    {lens.error ? <div><small>{lens.error}</small></div> : rows.length ? rows.map(packageRow)
      : <div><small>No package passes our checks on this capture.</small></div>}
  </details>
}
