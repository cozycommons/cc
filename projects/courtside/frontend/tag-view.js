// Bench risk (bench-risk-v1) and Teammate out (teammate-out-v1): unproven eye-test tags (backend tags.py, docs/tags.md).
// One tag per row; the evidence is a picture a tap opens, never a sentence. Display only: no decision reads these.
const finite=Number.isFinite
const ids=p=>String(p?.id??'')
// Fixed scales so a bar means the same thing on every row: minutes on 0-40, shots on 0-25, fantasy points on 0-60.
const SCALES={fpts:[0,60],minutes:[0,40],fga:[0,25]}
const LABELS={fpts:'FPTS',minutes:'Min',fga:'FGA'}
export const TAG_TEXT={bench_risk:'Bench risk',teammate_out:'Teammate out'}
const TONE={teammate_out:'success'}
// A score below this shows no tag; the eye-test sheet still carries the row.
export const TAG_MIN=.25
const pct=(key,v)=>{const [lo,hi]=SCALES[key];return Math.max(0,Math.min(100,(v-lo)/(hi-lo)*100))}
const fmt=(key,v)=>!finite(v)?'?':(Math.round(v*10)/10).toString()
// Recent against what was expected: the bar is recent, the tick the baseline. `down` marks the recent side lower.
export function pairRow(key,recent,baseline){if(!finite(recent)||!finite(baseline))return null
 return {key,label:LABELS[key],recent:pct(key,recent),baseline:pct(key,baseline),text:`${fmt(key,recent)} · ${fmt(key,baseline)}`,down:recent<baseline}}
export function tagEvidence(key,tag){const e=tag?.evidence;if(!e)return null
 if(key==='teammate_out')return {key,rows:[pairRow('fpts',e.baseline_fpts+e.bump,e.baseline_fpts),pairRow('minutes',e.baseline_minutes+e.minutes_bump,e.baseline_minutes),pairRow('fga',e.baseline_fga+e.shots_bump,e.baseline_fga)].filter(Boolean),context:`${e.star} · ${e.return_date||'?'} · ${e.source} · n=${e.with_games}/${e.without_games}`}
 // Bench risk: his team's games as dots (filled = a 20+ blowout), his blowout 4th quarters (filled = sat), minutes close vs blowout.
 return {key,rows:[pairRow('minutes',e.minutes?.blowout,e.minutes?.close)].filter(Boolean),
  team:Array.from({length:e.team_games||0},(_,i)=>i<(e.blowouts||0)),sat:(e.games||[]).map(g=>({benched:!!g.benched,title:`${g.date} · margin ${g.margin>0?'+':''}${g.margin} · Q4 ${g.q4} of ${e.q4_close} min`}))}
}
// The player's tags from the eye test, strongest first, above TAG_MIN, each shaped like a Moves tag.
export function playerTags(eye,player){const t=eye?.players?.[ids(player)]?.tags||{},v=eye?.tags?.versions||{}
 return Object.entries(t).filter(([k,x])=>TAG_TEXT[k]&&finite(x?.score)&&x.score>=TAG_MIN).sort((a,b)=>b[1].score-a[1].score)
  .map(([key,x])=>({key,text:TAG_TEXT[key]+(key==='teammate_out'?` +${x.evidence.bump}/g`:''),tone:TONE[key]||'danger',title:`${v[key]||key}, unproven · ${Math.round(x.score*100)}`,evidence:tagEvidence(key,x)}))}
// news-watch-v1 (backend news_watch.py, docs/news-watch.md): the web-news status of a player as one tag with its
// source outlets as links. Unproven and display only; the one-sentence paraphrase stays in the title, not the row.
const NEWS_ALERT=new Set(['indefinite','away_from_team','suspended','season_ending','out_extended'])
const host=u=>{try{return new URL(u).hostname.replace(/^www\./,'')}catch{return u}}
export function newsTag(n){if(!n||!n.status_class||n.status_class==='healthy')return null
 const alert=NEWS_ALERT.has(n.status_class),links=[],seen=new Set()
 for(const s of n.sources||[]){const name=s.outlet||host(s.url);if(seen.has(name))continue;seen.add(name);links.push({name,url:s.url,published:s.published})}
 return {key:'news',text:`news: ${n.label}`,tone:alert||n.conflicts_espn?'danger':'muted',alert,conflicts:!!n.conflicts_espn,links,
  title:['news-watch-v1, unproven',Number.isFinite(n.confidence)&&`${Math.round(n.confidence*100)}%`,n.expected_return?`back ${n.expected_return} (${n.return_basis})`:'no return date',n.conflicts_espn&&'conflicts ESPN',n.summary].filter(Boolean).join(' · ')}}
// absence-v1 (backend absence.py, docs/absence.md): the official report's reason and circumstance flags as one
// tag beside the news tag. Unproven and display only. The severity line appears only when the backend sends one
// (its study failed the preregistered bar on 2026-11-13, so today it never does).
const ABSENCE_ALERT=new Set(['non_injury','unlisted','repeat_body_30d','second_absence_30d'])
const ABSENCE_FLAG={non_injury:'non-injury',unlisted:'off official report',repeat_body_30d:'same body part again',second_absence_30d:'2nd absence in 30d',lottery_team:'lottery team'}
const CATEGORY={personal:'personal reasons',not_with_team:'not with team',suspension:'suspension'}
export function absenceTag(a){if(!a)return null
 const flags=a.flags||[],alert=flags.some(f=>ABSENCE_ALERT.has(f))
 if(!alert&&!a.severity)return null
 const lead=a.non_injury?CATEGORY[a.non_injury.category]||a.non_injury.category:ABSENCE_FLAG[flags.find(f=>ABSENCE_ALERT.has(f))]
 const o=a.official,s=a.severity
 return {key:'absence',text:`absence: ${lead||a.diagnosis?.label||'out'}`,tone:a.non_injury||flags.includes('unlisted')?'danger':'muted',alert,
  severity:s?`${a.diagnosis.label}: typical ${s.q25}–${s.q75} games, ${Math.round(s.p14*100)}% back in 14d`:null,
  title:['absence-v1, unproven',o?`official ${o.status}${o.reason?` · ${o.reason}`:''}${o.stale?' (no longer listed)':''}`:'not on the official report',
   a.espn?.status&&`ESPN ${a.espn.status}${a.espn.return_date?` back ${a.espn.return_date}`:''}`,
   flags.map(f=>ABSENCE_FLAG[f]||f).join(', ')||null,a.team_context&&`team ${a.team_context.tier} ${Math.round(a.team_context.p*100)}%`].filter(Boolean).join(' · ')}}
// limbo-events-v1 (backend limbo_events.py, docs/news-watch.md#limbo-events): a team change, an IR player ESPN no
// longer lists OUT, or a no-timeline override ending tomorrow while news still says away. One tag beside news and
// absence, the strongest event leading; the rest sit in its title. Display only; it authorizes nothing.
const LIMBO_ORDER=['ir_ineligible','team_change','override_expiry','trade_hint']
const md=v=>v?v.slice(5).replace('-','/'):'?'
const LIMBO_TEXT={team_change:e=>`traded: ${e.from_abbrev} → ${e.to_abbrev}`,ir_ineligible:()=>'IR: not eligible',
 override_expiry:e=>`override ends ${md(e.until)}`,trade_hint:()=>'trade reported'}
export function limboTag(events){if(!events?.length)return null
 const known=events.filter(e=>LIMBO_TEXT[e.kind])
 if(!known.length)return null
 const lead=[...known].sort((a,b)=>LIMBO_ORDER.indexOf(a.kind)-LIMBO_ORDER.indexOf(b.kind))[0]
 return {key:'limbo',kind:lead.kind,text:LIMBO_TEXT[lead.kind](lead),tone:lead.kind==='trade_hint'?'muted':'danger',alert:true,
  title:['limbo-events-v1, display only',...known.map(e=>`${LIMBO_TEXT[e.kind](e)} · ${(e.observed_at||'').slice(0,10)}`)].join(' · ')}}
