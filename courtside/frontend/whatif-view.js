// whatif-v1 (backend whatif.py, docs/whatif.md): the engine's per-day price of an exact swap and each rostered
// player's positional need. The server computes both from Radar's saved snapshot; display only.
import {weekday} from './analytics-format.js'
const id=p=>String(p?.id??'')
// One compact mark: the slots only he can fill and the days, "Only C Sat". null when he is never the only one.
export function needFor(radar,player){const n=radar?.whatif?.need?.[id(player)];if(!n?.marks?.length)return null
 const slots=[...new Set(n.marks.map(m=>m.slot))],days=[...new Set(n.marks.map(m=>m.date))].map(weekday)
 return {text:`Only ${slots.join('/')} ${days.join(' ')}`,days:n.days.map(d=>({date:d.date,day:weekday(d.date).slice(0,2),state:d.state,slots:d.slots||[]}))}}
// The exact swap's what-if, keyed add:drop:effective date; a pickup row (no date) takes today's earliest effective date.
export function swapFor(radar,add,drop,date){const w=radar?.whatif;if(!w?.swaps||!add||!drop)return null
 return w.swaps[`${id(add)}:${id(drop)}:${date||w.effective}`]||null}
// Bars on one scale per swap: the day's credited points before and after, the change, the starts, and the
// slot types the swap empties or newly covers.
export function whatifBars(w){if(!w?.days?.length)return null
 const high=Math.max(1,...w.days.flatMap(d=>[d.before.points,d.after.points])),pct=v=>Math.max(0,Math.min(100,v/high*100))
 return {rows:w.days.map(d=>({date:d.date,day:weekday(d.date).slice(0,2),swapped:d.swapped,before:pct(d.before.points),after:pct(d.after.points),
   delta:d.delta,starts:`${d.before.starts}→${d.after.starts}`,emptied:d.emptied||[],filled:d.filled||[],title:(d.reasons||[]).join(' · ')})),
  total:w.matchup_delta,perGame:w.ros?.per_game,espn:w.ros?.espn_per_game,bar:w.ros?.hold_bar,drop:w.drop,add:w.add,illegal:w.illegal}}
