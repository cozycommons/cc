// field-v1 (owner, 2026-11-21): the league the way ESPN's app shows it, trending, top free agents by fantasy points,
// the transaction feed with what each player scored since, and our two opponents. Display only.
const finite=Number.isFinite
export const owned=r=>finite(r?.owned)?`${r.owned<10?r.owned.toFixed(1):Math.round(r.owned)}%`:'—'
export const change=r=>finite(r?.change)?`${r.change>0?'+':''}${r.change.toFixed(1)} today`:''
export const last5=r=>finite(r?.last5)?r.last5.toFixed(1):'—'
// Chips only when they change what you would do: a claim worth making, our own recent drop, a fragile stretch, waivers.
export function leaderChips(r){
 const chips=[]
 if(r.claim)chips.push({label:'Worth a claim',tone:'success',title:'claim-watch-v1: at or above our hold bar; a claim needs your yes'})
 if(r.status==='WAIVERS'&&!r.claim)chips.push({label:'Waivers',tone:'muted',title:'On waivers: a claim, not an add'})
 if(r.dropped_by_us)chips.push({label:'We dropped him',tone:'muted',title:'Dropped by us in the last 14 days; back only above the hold bar'})
 if(finite(r.fragile)&&r.fragile>=0.6)chips.push({label:'Fraud watch: fragile · unproven',tone:'danger',title:`Fraud watch (unproven) ${r.fragile.toFixed(2)}: ${(r.flags||[]).join(', ').replaceAll('_',' ')}; autopilot never adds him`})
 return chips
}
// One feed row: who, then each player in or out with what he has scored since (played games only).
export function feedRows(feed=[]){
 return feed.map(e=>({key:`${e.at}:${e.team_id}`,who:e.team||e.manager||'?',when:e.at,
  moves:e.moves.map(m=>({...m,dir:m.kind==='DROP'?'out':'in',since:m.games?`${m.points} FP in ${m.games}`:'no game yet'}))}))
}
// An opponent's roster reduced to what moves a matchup: who is running hot or cold against ESPN, best first.
export function opponentView(o){
 if(!o)return null
 const streaks=o.roster.filter(p=>p.read).slice(0,6)
 const style=o.style?`${o.style}${finite(o.adds_per_week)?` · ${o.adds_per_week} adds a week`:''}`:null
 return {...o,streaks,style,top:o.roster.filter(p=>finite(p.last5)).slice(0,5)}
}

// Preserve the five top scorers and show the additional hot/cold players.
export function formPlayers(opponent){
 const {top,streaks}=opponent
 return [...top,...streaks.filter(player=>!top.includes(player))]
}

// fa-watch-v1 (owner, 2026-11-26, after Kevin Porter Jr.): free agents the market just moved on, or a rival just
// dropped, that beat our weakest droppable player. Chips name the event; stance words come from creators. Display only.
export function watchChips(r){
 const chips=[]
 if(r.drop){
  const quick=Number.isFinite(r.drop.held_hours)&&r.drop.held_hours<24
  chips.push({label:`Dropped by ${r.drop.team}`,tone:'danger',title:quick?`Held ${Math.round(r.drop.held_hours)} h: a drop within a day of the add skips waivers here`:'Rival drop in the last day'})
 }
 if(r.surge)chips.push({label:`Ownership ${change(r)}`,tone:'success',title:'ESPN-wide percent owned, change today: the market saw something (signing, return, role)'})
 if(r.unsigned)chips.push({label:'No NBA team listed',tone:'muted',title:'ESPN has not attached a team yet: a signing in progress'})
 if(r.value_source==='espn')chips.push({label:'ESPN price',tone:'muted',title:'No corrected value saved: ESPN projection on our scale, no free-agent bias'})
 return chips
}
export const watchTakes=r=>(r.takes||[]).slice(0,3).map(t=>`${t.creator}: ${t.stance}`).join(' · ')
export const watchCommand=r=>`courtside whatif --add "${r.name}"`

// nba-moves-v1 (owner, 2026-11-26: "I MUST be able to see that Orlando move ... I don't follow the NBA"): every
// signing, waiver, trade and G League move ESPN reports that touches this league, with who has him here.
const MOVE_LABELS={signed:['Signed','success'],traded:['Traded','danger'],waived:['Waived','danger'],claimed:['Claimed','success'],g_league:['G League','muted'],team:['New team','muted']}
const TEAMS={1:'ATL',2:'BOS',3:'NOP',4:'CHI',5:'CLE',6:'DAL',7:'DEN',8:'DET',9:'GSW',10:'HOU',11:'IND',12:'LAC',13:'LAL',14:'MIA',15:'MIL',16:'MIN',17:'BKN',18:'NYK',19:'ORL',20:'PHI',21:'PHX',22:'POR',23:'SAC',24:'SAS',25:'OKC',26:'UTA',27:'WAS',28:'TOR',29:'MEM',30:'CHA'}
export function nbaMoveRow(r){
 const [label,tone]=MOVE_LABELS[r.kind]||[r.kind,'muted']
 const to=r.to_team?TEAMS[r.to_team]||'?':'no team yet',from=r.from_team?TEAMS[r.from_team]:null
 const here={ours:['Ours','danger'],rival:[`On ${r.fantasy_team||'a rival'}`,'muted'],free_agent:['Free agent here','success'],waivers:['On waivers here','success']}[r.here]
 return {key:r.move_id,name:r.name,teams:from?`${from} → ${to}`:to,chips:[{label,tone},...(here?[{label:here[0],tone:here[1]}]:[])],
  owned:Number.isFinite(r.owned)?`${r.owned<10?r.owned.toFixed(1):Math.round(r.owned)}% owned on ESPN`:null,
  headline:r.headline,when:r.published,matters:r.matters,
  command:['free_agent','waivers'].includes(r.here)?`courtside whatif --add "${r.name}"`:null}
}
