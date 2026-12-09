// value-read-v1 (/api/value-read): market price against our corrected value for any player, and whether
// shooting luck or a minutes shift explains the gap. Unproven, display only; nothing ranks or decides on it.
export const GROUPS=[['ours','Ours'],['free','Free agents'],['rivals','Rivals']]
const TONES={fair:'muted',luck:'muted',part_luck:'muted',minutes:'danger',unchecked:'muted'}
export const signed=v=>Number.isFinite(v)?`${v>0?'+':''}${v.toFixed(1)}`:'—'
const one=v=>Number.isFinite(v)?v.toFixed(1):'—'
export function inGroup(r,group){return group==='ours'?r.owner==='ours':group==='free'?r.team_id===0:r.owner!=='ours'&&r.team_id!==0}
// One player's row, or null when the feed has no market price or no value of ours for him.
export function valueReadRow(feed,id){return feed?.rows?.find(r=>r.id===id)||null}
// A group's rows, biggest gap first (the feed's order), filtered by a name query.
export function valueReadRows(feed,group,query=''){const q=query.trim().toLowerCase()
 return (feed?.rows||[]).filter(r=>inGroup(r,group)&&(!q||r.name.toLowerCase().includes(q)))}
export function readChip(r){return {label:r.label||'No read',tone:r.read==='real'?(r.direction==='high'?'home':'away'):TONES[r.read]||'muted'}}
// The marks on one shared axis: market, ours, ours without shooting luck, season and last five.
export function marks(r){return [['market',r.market],['ours',r.ours],['neutral',r.neutral_ours],['season',r.season],['last',r.last]]
 .filter(([,v])=>Number.isFinite(v)).map(([kind,value])=>({kind,value}))}
export function scale(rows){const vs=rows.flatMap(r=>marks(r).map(m=>m.value));if(!vs.length)return null
 const lo=Math.floor(Math.min(...vs)-1),hi=Math.ceil(Math.max(...vs)+1);return {lo,hi,x:v=>2+(v-lo)/(hi-lo||1)*96}}
// Plain lines for the sheet, numbers first.
export function why(r,par){const lines=[`Market ${one(r.market)} · ours ${one(r.ours)} · ${signed(r.over)}/g past par${Number.isFinite(par)?` (${signed(par)})`:''}`]
 if(Number.isFinite(r.luck_part))lines.push(`Ours without shooting luck ${one(r.neutral_ours)} (${signed(r.luck_part)}) · last ${r.window_games??5} ${one(r.last)}, ${signed(r.last_luck)} of it luck · season ${one(r.season)}`)
 else lines.push('No luck read: fewer than 3 games in 15 days')
 if(Number.isFinite(r.minutes_last))lines.push(`Minutes ${one(r.minutes_last)} last ${r.window_games??5} vs ${one(r.minutes_before)} before`)
 return lines}
