import React from 'react'
import {number} from './ui'
import {signedFantasy} from './analytics-format.js'

function Totals({lens, children}) {
  const weeks = Math.ceil((Date.parse(lens.end) - Date.parse(lens.start) + 86400000) / 604800000)
  return <div className="cs-table-wrap"><table className="cs-table">
    <thead><tr><th>FPTS</th>{Array.from({length:weeks}, (_, i) => <th key={i}>Week {i + 1}</th>)}<th>Through March</th></tr></thead>
    <tbody>{children}</tbody>
  </table></div>
}

function PlayerRow({player}) {
  const cuts = player.activation_cuts.map(c => `${c.name || 'open active spot'} ${Math.round(c.probability * 100)}%`)
  return <tr>
    <td><b>{player.name}</b>{player.team && <small> · {player.team}</small>}
      <div><small>{[player.basis, player.games_missed != null && `${player.games_missed} games missed`,
                    player.espn_date && `ESPN ${player.espn_date}`].filter(Boolean).join(' · ')}</small></div>
      {player.ir && <div><small>{cuts.length ? `Activation: ${cuts.join(', ')}` : 'Activation unavailable in these draws'}</small></div>}
    </td>
    {player.weekly_fpts.map((x, i) => <td key={i}>{number(x)}</td>)}
    <td>{number(player.through_march)}</td>
  </tr>
}

export function TradeReturnBoard({lens}) {
  if (!lens?.players?.length && !lens?.unavailable?.length) return null
  return <details>
    <summary>Injury and away returns · {lens.label}</summary>
    {lens.players.length > 0 && <Totals lens={lens}>{lens.players.map(p => <PlayerRow key={p.id} player={p}/>)}</Totals>}
    {lens.unavailable?.map(message => <div key={message}><small>{message}</small></div>)}
  </details>
}

export function TradeReturnPackage({lens}) {
  if (!lens) return null
  return <section>
    <b>Injury and away returns · {lens.label}</b>
    {lens.error ? <div>{lens.error}</div> : <>
      <Totals lens={lens}>{lens.teams.map(({id, name, before, after}) => <tr key={id}>
        <td>{name} Δ{after.cuts.length > 0 && <div><small>Trade cuts: {after.cuts.join(', ')}</small></div>}</td>
        {after.weekly_fpts.map((x, i) => <td key={i}>{signedFantasy(x - before.weekly_fpts[i])}</td>)}
        <td>{signedFantasy(after.through_march - before.through_march)}</td>
      </tr>)}</Totals>
      {lens.teams.filter(t => t.before.players.length || t.after.players.length).map(t =>
        <details key={t.id}><summary>{t.name} recovery and activation</summary>
          {['before', 'after'].filter(k => t[k].players.length > 0).map(k =>
            <div key={k}><small>{k === 'before' ? 'Before trade' : 'After trade'}</small>
              <Totals lens={lens}>{t[k].players.map(p => <PlayerRow key={p.id} player={p}/>)}</Totals>
            </div>)}
        </details>)}
    </>}
  </section>
}
