import React from 'react'
import {eyeLines} from './roster-view.js'
import {shadowLine} from './player-value-view.js'
// Evidence a move carries beyond its own model: eye test per player, the player value shadow and
// notes from other screens. None of it ranks or gates the move.
export default function MoveEvidence({gain=[],lose=[],eye,notes=[]}){
 const players=[...gain,...lose].map(p=>({p,lines:eyeLines(eye?.players?.[p.id])})).filter(x=>x.lines.length),shadow=shadowLine(gain,lose,eye?.players),shown=notes.filter(Boolean)
 if(!players.length&&!shadow&&!shown.length)return null
 return <>{shown.map(n=><span key={n}>{n}</span>)}{(players.length>0||shadow)&&<span className="cs-muted"><b>Eye test, not in decisions</b>{players.map(({p,lines})=><span key={p.id} className="cs-block cs-eye-player"><b>{p.name}</b>{lines.map(l=><span key={l} className="cs-block">{l}</span>)}</span>)}{shadow&&<span className="cs-block">{shadow}</span>}</span>}</>
}
