export const pair = values => Array.isArray(values) && values.length === 2 && values.every(Number.isFinite)
export const fantasy = value => Number.isFinite(value) ? value.toFixed(1) : '—'
export const signedFantasy = value => Number.isFinite(value) ? `${value>0?'+':''}${fantasy(value)}` : '—'
// The matchup forecast that computed a number, from its `forecast_version` ('matchup-v2.2' -> 'matchup v2.2').
// Older saves carry no version; they were matchup v2.
export const matchupName = version => (version || 'matchup-v2').replace('matchup-', 'matchup ')
export const weekday = value => new Date(`${value}T12:00:00`).toLocaleDateString([], {weekday:'short'})

// Round the home side once, then complement it: 79.5 / 20.5 cannot read 80 + 21.
export function winPercentages(chance,final=false) {
 if(!Number.isFinite(chance))return ['—','—']
 const p=Math.max(0,Math.min(100,chance)),rounded=Math.round(p)
 if(!final&&(p>99||p<1))return p>99?['>99%','<1%']:['<1%','>99%']
 return [`${rounded}%`,`${100-rounded}%`]
}
// Our own players read by surname where the full name sits in a title; a one-word name stays whole.
// others: names that could share the surname (our roster); a shared surname keeps the first initial.
export const surname = (name, others = []) => {
  const parts = String(name || '').trim().split(/\s+/)
  if (parts.length < 2) return parts[0] || '?'
  const last = parts.slice(1).join(' ')
  return (others || []).some(o => o && o !== name && surname(o) === last) ? `${parts[0][0]}. ${last}` : last
}
export const surnames = (players, others = []) => (players || []).map(p => surname(p.name, others)).join(' + ')
// A trade row's first line: one player by full name, a package by surnames so it fits one phone line.
export const getNames = players => (players || []).length > 1 ? surnames(players) : (players || []).map(p => p.name).join('') || '?'
