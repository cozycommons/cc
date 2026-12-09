import {ptHint} from './ui/state.js'
const present=(...values)=>values.find(v=>v!==undefined&&v!==null)
export const settingValue=(value,suffix='')=>value==null?'unverified':`${value}${suffix}`
export function settingsRows(settings={}) {
 const a=settings.acquisitionSettings||{},t=settings.tradeSettings||{},s=settings.scheduleSettings||{},r=settings.rosterSettings||{},c=settings.calendar||{}
 const deadline=present(t.deadlineDate,t.tradeDeadlineDate,a.tradeDeadlineDate)
 const when=Number.isFinite(deadline)?new Date(deadline).toLocaleString('en-US',{weekday:'short',year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})+ptHint(deadline):'unverified'
 const days=present(a.waiverProcessDays,a.waiverDays)
 const dayNames=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']
 const friendly=value=>typeof value==='string'?value.toLowerCase().replaceAll('_',' ').replace(/^./,c=>c.toUpperCase()).replace('H2h','H2H'):value
 const waiverDays=Array.isArray(days)?days.map(d=>typeof d==='number'?dayNames[d]??String(d):friendly(d)).join(', '):friendly(days)
 const waiverType=present(a.acquisitionType,a.waiverType,a.type)
 const waivers=waiverType==='WAIVERS_TRADITIONAL'?'Traditional waivers':friendly(waiverType)
 const rounds=(c.playoff_rounds||[]).map(round=>`${round.start} – ${round.end}`).join(' · ')
 return [
  ['Trade deadline',when],
  ['Trade review',settingValue(present(t.revisionHours,t.tradeReviewPeriod,t.tradeReviewHours,a.tradeReviewPeriod),' h')],
  ['Veto votes',settingValue(present(t.vetoVotesRequired,t.tradeVetoVotesRequired,a.tradeVetoVotesRequired,a.vetoVotesRequired))],
  ['Regular season',`${settingValue(s.matchupPeriodCount)} matchups · ends ${c.regular_end||'unverified'}`],
  ['Playoffs',`${settingValue(s.playoffTeamCount)} teams · ${settingValue(friendly(s.playoffSeedingRule))} · ${settingValue(s.playoffMatchupPeriodLength)}-week rounds`],
  ['Playoff windows',rounds||'unverified'],
  ['Waivers',`${settingValue(waivers)} · ${settingValue(a.waiverHours,' h')} · processed ${settingValue(waiverDays)}`],
  ['Roster add lock',r.rosterLocktimeType==='FIRSTGAME_SCORINGPERIOD'?'Locks at first tip of each day':r.rosterLocktimeType==='INDIVIDUAL_GAME'?'Locks at each player’s game': 'unverified'],
 ]
}
