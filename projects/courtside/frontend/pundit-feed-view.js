// pundit-feed-v1 (owner 2026-11-22): every pulled video with its link and what it said, so the pull is visible.
const WHERE={ours:'ours',opponent:'opponent',available:'available'}
const host=url=>{try{return new URL(url).hostname}catch{return ''}}
const under=(name,domain)=>name===domain||name.endsWith(`.${domain}`)
export const platform=url=>{const name=host(url||'')
 return under(name,'tiktok.com')?'TikTok':under(name,'youtube.com')||name==='youtu.be'?'YouTube':'Link'}
export const safeUrl=url=>/^https:\/\/(www\.)?(tiktok\.com|youtube\.com|youtu\.be)\//.test(url||'')?url:null
// One line per take, ours and this week's opponent first: "Tre Jones · add · ours".
export function takeLines(takes=[]){
 const rank=t=>t.where==='ours'?0:t.where==='opponent'?1:t.where==='available'?2:3
 return [...takes].sort((a,b)=>rank(a)-rank(b)).map((t,i)=>({key:`${i}:${t.player}`,player:t.player,stance:t.stance,
  where:WHERE[t.where]||null,fragile:t.fragile,reason:String(t.reason||'').startsWith('Paraphrase withheld')?null:t.reason||null}))
}
export function feedSummary(data){
 const items=data?.items||[],last=items.map(i=>i.detected_at).filter(Boolean).sort().at(-1)
 return {count:items.length,other:data?.other||0,last,takes:items.reduce((n,i)=>n+i.takes.length,0)}
}

// pundit-read-v1 (owner 2026-11-22: "too many words ... not proper aggregation or synthesizing"): one row per player
// across every creator's newest take in the feed window, counted by distinct creator. Display only.
const UP=new Set(['add','buy','stream']),DOWN=new Set(['sell','drop'])
export const SIDE=stance=>UP.has(stance)?'up':DOWN.has(stance)?'down':'keep'
export const READ_SECTIONS=[['ours','Our roster'],['opponent','Opponent'],['available','Available'],['elsewhere','Elsewhere']]
export function verdict({up,keep,down,calls}){
 if(up&&down)return 'Split'
 if(down)return calls.some(c=>c.stance==='sell')?'Sell':'Drop'
 if(up&&up>=keep)return calls.every(c=>!UP.has(c.stance)||c.stance==='stream')?'Stream':'Add'
 return 'Hold'
}
// pundit-minutes-v1 chip text: the learned minutes shift, and whose minutes a borrowed role runs on.
export function minutesNote(m){
 if(!m)return null
 const parts=[]
 if(Math.abs(m.shift)>=0.1)parts.push(`min ${m.shift>0?'+':''}${m.shift.toFixed(1)}`)
 const b=(m.borrowed||[])[0]
 if(m.position_context)parts.push(m.position_context)
 if(b)parts.push(b.back?`${b.teammate.split(' ').pop()} back`:`cites ${b.teammate.split(' ').pop()}${b.return_date?` ${b.return_date.slice(5)}`:''}`)
 return parts.join(' · ')||null
}

export function punditRead(data){
 const items=data?.items||[],newest=new Map()
 for(const item of items)for(const t of item.takes||[]){
  const key=`${t.player_id??t.player}|${item.creator}`,at=item.published_at||''
  if(!newest.has(key)||at>newest.get(key).at)newest.set(key,{...t,at,creator:item.creator,listed:item.listed!==false,url:safeUrl(item.url),
   reason:String(t.reason||'').startsWith('Paraphrase withheld')?null:t.reason||null})
 }
 const players=new Map()
 for(const t of newest.values()){
  const id=t.player_id??t.player,p=players.get(id)||{id:t.player_id,name:t.player,where:null,fragile:null,calls:[],up:0,keep:0,down:0}
  p.where=p.where||t.where||null;p.fragile=Math.max(p.fragile??0,t.fragile??0)||null;p[SIDE(t.stance)]++;p.calls.push(t);players.set(id,p)
 }
 const minutes=data?.minutes||{}
 const rows=[...players.values()].map(p=>({...p,creators:p.calls.length,verdict:verdict(p),minutes:minutes[String(p.id)]||null,calls:p.calls.sort((a,b)=>b.at.localeCompare(a.at))}))
  .sort((a,b)=>b.creators-a.creators||(b.up-b.down)-(a.up-a.down)||a.name.localeCompare(b.name))
 return {creators:new Set([...newest.values()].map(t=>t.creator)).size,videos:items.length,max:Math.max(1,...rows.map(r=>r.creators)),
  sections:READ_SECTIONS.map(([key,label])=>({key,label,players:rows.filter(r=>(r.where||'elsewhere')===key)})).filter(s=>s.players.length)}
}

// Learning loop (signal-gate-v1): each LLM-derived signal's state and how far its edge gate has come.
const LOOP_STATE={shadow:'Testing',promoted:'In the model',demoted:'Switched off',unknown:'Unknown'}
export function loopRows(loop){
 return (loop?.signals||[]).map(s=>{
  const e=s.evidence||{},need=e.need||{}
  const parts=e.rule==='gate'?['rows','players','days'].map(k=>({key:k,have:e[k]||0,need:need[k]||1})):[]
  const progress=parts.length?Math.min(1,...parts.map(p=>p.have/p.need)):null
  return {name:s.name,label:s.label,target:s.target,unit:s.unit,
   state:s.off?'Owner off':LOOP_STATE[s.state]||s.state,tone:s.off?'keep':s.state==='promoted'?'up':s.state==='demoted'?'down':'keep',
   progress,parts,gain:e.gain||null,tripwire:e.rule==='tripwire'?{rows:e.rows,need:need.rows,mean:e.mean}:null}
 })
}
