export function rotationView(data){
 const r=data?.live_rotation
 if(!r||r.status==='not_live')return null
 const chance=Number.isFinite(r.chance)?`${Math.round(r.chance)}%`:null
 const rows=(r.changes||[]).map(p=>({...p,scale:Math.max(1,p.before,p.after)}))
 const bench=(r.coverage||[]).filter(p=>p.covered!==false&&p.on_court===false&&(p.fouls!=null||p.return_evidence)).map(p=>{
  const e=p.return_evidence||{},now=p.return_now||{}
  return {...p,returnPct:Number.isFinite(e.return_probability_at_bench)?Math.round(e.return_probability_at_bench*100):null,
   nowPct:Number.isFinite(now.return_probability)?Math.round(now.return_probability*100):null,
   evidence:e,now,
   sample:e.n>=20?`${e.returns}/${e.n} returned in similar Q4 benchings`:e.n!=null?`Only ${e.n} comparable benchings; return unknown`:null}
 })
 return {chance,rows,bench,partial:r.status==='partial',unavailable:!chance,
  players:(r.coverage||[]).map(p=>({...p,scale:Math.max(1,p.before,p.after)})),desk:r.desk,
  games:Object.values(r.observations||{}).filter(g=>Array.isArray(g.teams)&&g.teams.length===2),
  baseline:Number.isFinite(r.baseline_chance)?`${Math.round(r.baseline_chance)}%`:null,
  captured:r.captured_at,coverage:r.coverage||[]}
}

// One live game as a card: logos by ESPN abbreviation, who leads, the game clock as a share of 48 minutes,
// our players in it, and ESPN's free Gamecast link.
const QUARTER=720,REGULATION=4*QUARTER
export const teamLogo=abbr=>abbr?`https://a.espncdn.com/i/teamlogos/nba/500/${String(abbr).toLowerCase()}.png`:null
export function gameClock(g){
 const c=String(g.clock??'')
 if(g.state==='post')return 'Final'
 if(!c)return `Q${g.period}`
 if(g.seconds_left===0||/^0+(:0+)?(\.0+)?$/.test(c))return g.period>=4?`End Q${g.period}`:g.period===2?'Half':`End Q${g.period}`
 return `Q${g.period} ${c.includes(':')?c:`0:${c.padStart(4,'0')}`}`
}
export function gameCard(g,coverage=[]){
 const [a,b]=g.teams,period=Math.max(1,g.period||1)
 const elapsed=Math.min(REGULATION,(Math.min(period,4)-1)*QUARTER+(QUARTER-Math.min(QUARTER,Math.max(0,g.seconds_left??QUARTER))))
 const inGame=new Set(Object.keys(g.players||{}))
 const ours=coverage.filter(p=>p.side===0&&inGame.has(String(p.id))).map(p=>({id:p.id,name:p.name}))
 const theirs=coverage.filter(p=>p.side===1&&inGame.has(String(p.id))).map(p=>({id:p.id,name:p.name}))
 return {id:g.game_id,live:g.state==='in',status:gameClock(g),progress:g.state==='post'?100:Math.round(elapsed/REGULATION*100),
  teams:[a,b].map((t,i)=>({abbr:t.name,score:Math.round(t.score),logo:teamLogo(t.name),leading:t.score>[a,b][1-i].score})),
  ours,theirs,link:`https://www.espn.com/nba/game/_/gameId/${g.game_id}`}
}
