import React,{useState} from 'react'
import {rotationView,gameCard} from './live-rotation-view.js'
import {PlayerChip} from './ui'
import {shortName} from './ui/state.js'

const signed=n=>`${n>0?'+':''}${n}`

function Logo({src,abbr}){const [broken,setBroken]=useState(false)
 return <span className="cs-live-logo">{src&&!broken?<img src={src} alt="" referrerPolicy="no-referrer" onError={()=>setBroken(true)}/>:abbr}</span>}

function Faces({players,side}){if(!players.length)return null
 return <span className={`cs-live-faces cs-live-faces--${side}`} title={`${side==='us'?'Ours':'Theirs'}: ${players.map(p=>p.name).join(', ')}`}>
  {players.slice(0,3).map(p=><PlayerChip key={p.id} player={p} bare/>)}</span>}

// One NBA game: both teams with logos, the leader in bold, the clock as a bar of 48 minutes, our and their players
// in it as faces, and ESPN's free Gamecast one tap away.
function GameCard({card}){
 return <a className={`cs-live-game${card.live?' is-live':''}${card.ours.length?' has-ours':''}`} href={card.link} target="_blank" rel="noreferrer"
  aria-label={`${card.teams.map(t=>`${t.abbr} ${t.score}`).join(', ')}, ${card.status}. Open ESPN Gamecast`}>
  {card.teams.map(t=><span key={t.abbr} className={`cs-live-team${t.leading?' is-leading':''}`}><Logo src={t.logo} abbr={t.abbr}/><b>{t.abbr}</b><strong>{t.score}</strong></span>)}
  <span className="cs-live-clock">{card.live&&<i className="cs-live-dot" aria-hidden="true"/>}{card.status}</span>
  <span className="cs-live-progress" aria-hidden="true"><span style={{width:`${card.progress}%`}}/></span>
  <span className="cs-live-who"><Faces players={card.ours} side="us"/><Faces players={card.theirs} side="them"/></span>
 </a>}

function Fouls({n}){if(n==null)return null
 return <span className={`cs-live-fouls${n>=5?' is-danger':''}`} title={`${n} foul${n===1?'':'s'}`} aria-label={`${n} fouls`}>
  {Array.from({length:6},(_,i)=><i key={i} className={i<n?'on':undefined}/>)}</span>}

// Live desk: the week's odds while games are on, the games behind them, and whose remaining points move them.
export default function LiveRotation({data}){
 const view=rotationView(data)
 if(!view)return null
 const captured=new Date(view.captured),margin=view.desk?.margin_80
 const cards=view.games.map(g=>gameCard(g,view.coverage))
 const scale=Math.max(1,...view.players.map(p=>Math.max(p.before,p.after)))
 return <details className="cs-live-rotation" open><summary><b><i className="cs-live-dot" aria-hidden="true"/>Live{view.chance?` · ${view.chance}`:' · unavailable'}</b>{view.partial&&<span className="cs-muted">partial coverage</span>}</summary>
  <p className="cs-muted cs-live-meta">{Number.isFinite(captured.getTime())?`As of ${captured.toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})}`:''}
   {margin?` · final margin ${signed(margin[0])} to ${signed(margin[1])} (80%)`:''}
   {!view.unavailable&&view.baseline&&view.baseline!==view.chance?` · benchings move it from ${view.baseline}`:''}</p>
  {cards.length>0&&<div className="cs-live-games">{cards.map(c=><GameCard key={c.id} card={c}/>)}</div>}
  {view.unavailable?<p className="cs-muted">Live rotations unavailable; the odds above use the clock forecast.</p>:<>
   <h4>Remaining points</h4>
   {view.players.map(p=><div className={`cs-live-player cs-live-player--${p.side===0?'us':'them'}`} key={`${p.side}-${p.id}`}>
    <PlayerChip player={p} bare/>
    <span className="cs-live-name"><b>{shortName(p.name)}</b>
     <small>{p.on_court&&<i className="cs-live-dot cs-live-dot--court" aria-hidden="true"/>}{p.covered===false?'unknown':p.fouls===6?'fouled out':p.on_court?'on court':'bench'}<Fouls n={p.fouls}/></small></span>
    <span className="cs-live-bars" aria-label={`${p.name}: ${p.before} clock points, ${p.after} rotation points remaining`}>
     <span className="before" style={{width:`${p.before/scale*100}%`}}/><span className="after" style={{width:`${p.after/scale*100}%`}}/></span>
    <b className="cs-live-points" title={p.remaining_80?`${p.remaining_80.join(' to ')} (80% range)`:undefined}>{p.after.toFixed(1)}</b>
   </div>)}
  </>}
  {view.bench.map(p=><div className="cs-return-evidence" key={`bench-${p.side}-${p.id}`}>
   <b>{shortName(p.name)}{p.fouls===6?' · fouled out':p.last_substitution?.direction==='out'?` · out at ${p.last_substitution.clock}, Q${p.last_substitution.period}`:''}</b>
   {p.nowPct!=null&&<><span title={`${p.now.returns}/${p.now.n} comparable benchings returned after this long; unproven`}> · ~{p.nowPct}% to return</span>
    <span className="cs-live-progress cs-live-progress--return" aria-label={`Return estimate: ${p.nowPct}%`}><span style={{width:`${p.nowPct}%`}}/></span></>}
   {Number.isFinite(p.if_done_chance)&&<small>Week {p.if_done_chance.toFixed(0)}% if he scores no more{Number.isFinite(p.if_pace_chance)?` · ${p.if_pace_chance.toFixed(0)}% if he keeps pace`:''}</small>}
  </div>)}
  <details><summary>How this works</summary><p className="cs-muted">Unproven, for fun. Banked scores and future games stay fixed. Ordinary rests keep the clock projection. A starter benched with 24+ minutes, a 25+ margin and at most 9 minutes left in Q4 keeps an illustrative 15% of remaining clock production. Six fouls means zero more points. Return estimates come from broad groups of comparable benchings, not the player's own record. In-game injuries and coaching patterns are not modeled. Game cards open ESPN Gamecast.</p></details>
 </details>
}
