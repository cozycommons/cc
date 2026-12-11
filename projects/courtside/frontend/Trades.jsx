import React,{useState} from 'react'
import {PlayerChip,Blocked,Stat,number} from './ui'
import TradeWorkbench from './TradeWorkbench'
import {TradeReturnBoard} from './TradeReturn'
import {ConsolidationBoard} from './Consolidation'
import Evidence,{PartnerSentiment} from './Evidence'
import TradeExplore from './TradeExplore'
import {Offer,OfferStatus} from './Offers'
import MoveEvidence from './MoveEvidence'
import {PlayerButton} from './PlayerSheet'
import {tradeGains,tradeGate,tradeMoveRows,shownTradeRows,packageId,tradeOddsScope,variantsHeading,valueBalance,gainBalance,partnerLossText,partnerPointsLoss} from './trades-view.js'
import {signedFantasy,surnames,surname,getNames} from './analytics-format.js'
import {SheetRow} from './ui/Sheet'
import {rowId} from './player-verdict.js'
import {PlayerAxes,AxesHeader} from './AxesStrip'
const dates=h=>h?.start&&h?.end?`${h.start.slice(5).replace('-','/')}–${h.end.slice(5).replace('-','/')}`:'dates unverified'
// Mounts its children only once opened, so a closed row never fetches.
export function Lazy({summary,children}){const [open,setOpen]=useState(false);return <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>{summary}</summary>{open&&children}</details>}
// The workbench preloaded with one package (a board row or a pending offer); any piece can change.
export function Variant({trade,notes}){return <Lazy summary="Try a variant"><TradeWorkbench notes={notes} initial={{partner:trade.partner_team_id,give:trade.give.map(p=>p.id),get:trade.get.map(p=>p.id)}}/></Lazy>}
// The board row's evidence; a pending offer for the same package carries it too.
export function TradeDetail({trade,notes,lenses=[],eye,forecast,evidence=true,rule=null}){const [copied,setCopied]=useState(false),[copyError,setCopyError]=useState(false),gate=tradeGate(trade),stream=trade.stream_slot;return <>{trade.our_drop&&<span>{trade.shape_label}</span>}<div className="cs-grid">{[['Give',trade.give],['Get',trade.get]].map(([label,players])=><div key={label}><b>{label}</b>{players.map(p=>{const lens=lenses.find(x=>x.id===p.id);return <div key={p.id}><PlayerButton player={p}><PlayerChip player={p}/></PlayerButton><PartnerSentiment sentiment={lens?.pundit_sentiment}/><Evidence player={{...p,...lens}} notes={notes}/></div>})}</div>)}</div><div className="cs-stats"><Stat label="Our ESPN Δ" value={signedFantasy(trade.our_public_gain)}/><Stat label="Our Courtside Δ" value={signedFantasy(trade.our_private_gain)}/><Stat label="Their ESPN Δ" value={signedFantasy(trade.partner_public_gain)}/><Stat label="Their Market Δ" value={signedFantasy(trade.partner_perceived_gain)}/><Stat label="Their Courtside Δ" value={signedFantasy(trade.partner_private_gain)}/></div>{gate.label==='Blocked'?<Blocked reason={gate.reason}/>:(gate.label!=='Pass'||gate.reason!==rule)&&<span>{gate.label} · {gate.reason}</span>}<span>Forced drops · us {trade.our_drop?.name||'none'} · partner {trade.partner_drop?.name||'none'}</span>
 <span>Roster limits · us {legalLabel(trade.our_roster_legal)} · partner {legalLabel(trade.partner_roster_legal)}</span>
 {trade.partner_market?.summary&&<small className="cs-muted">{trade.partner_market.summary}</small>}
 {(trade.price_caveats||[]).map(note=><small className="cs-muted" key={note}>{note}</small>)}{stream?.player?<span>{stream.player?.name||'Replacement unverified'} · {number(stream.minutes)} min · {stream.extra_starter_games??stream.starter_games} extra starts · {stream.from_date}–{stream.through} · {stream.acquisitions??1} add</span>:<span>{stream?'No streamer credited':'No roster slot freed.'}</span>}<span>{stream?.description}</span>{stream&&trade.give.length>trade.get.length&&<small className="cs-muted">Freed-spot credit is {stream.model||'bounded-stream-v1'}: one streamer for at most seven dates, so 2- and 3-for-1s are undercounted.</small>}<div className="cs-reveal">{['private','public'].map(lens=>trade[`${lens}_odds`]&&<span key={lens}>{lens==='private'?`Courtside${forecast?` (${forecast})`:''}`:'ESPN'} · Ours {number(trade[`${lens}_odds`].our_before)}%→{number(trade[`${lens}_odds`].our_after)}% · Theirs {number(trade[`${lens}_odds`].partner_before)}%→{number(trade[`${lens}_odds`].partner_after)}%</span>)}{tradeOddsScope(trade)==='points_only'?<span>{trade.odds_reason}</span>:tradeOddsScope(trade)==='missing'?<Blocked reason="Playoff odds not checked"/>:null}</div><details><summary>Pitch</summary><span>{trade.pitch||'Pitch unavailable'}</span>{trade.pitch&&<button onClick={async()=>{try{await navigator.clipboard.writeText(trade.pitch);setCopied(true);setCopyError(false)}catch{setCopied(false);setCopyError(true)}}}>{copied?'Copied':'Copy pitch'}</button>}{copyError&&<span role="status">Copy unavailable</span>}</details>{evidence&&<MoveEvidence gain={trade.get} lose={trade.give} eye={eye}/>}<Variant trade={trade} notes={notes}/></>}
// variants: other packages for the same partner and the same players back or out, each its own expandable row.
// The partner by manager first name when known: a team name truncates at phone width.
const partnerName=(trade,teams)=>teams?.find(t=>t.id===trade.partner_team_id)?.manager_first||trade.partner_team_name
// The gate's chip in plain words; the gate itself is unchanged.
const CHIP={'Odds ↓':'No odds gain'}
// Acceptance-v1 labels describe the displayed market estimate.
const ACCEPT={likely:'Likely',plausible:'Plausible','long shot':'Long shot',unknown:'Not estimated'}
// The value balance (valueBalance): give and get bars on one scale, ticks where the give bar clears
// plausible and likely, then the acceptance dots, the ratio and a need tag. No sentence: the bars are the why.
export function ValueBalance({trade}){const b=valueBalance(trade);if(!b)return null;const bar=(key,side)=><div className="cs-vb-row"><small>{key==='give'?'Give':'Get'}</small><span className="cs-vb-track">{side.segments.map(p=><span key={p.id} className={`cs-vb-seg cs-vb-seg--${key}`} style={{width:`${p.pct}%`}} title={`${p.name} · ${number(p.value)}`}>{p.label&&<><PlayerChip player={p} bare/><span>{surname(p.name)}</span></>}</span>)}{key==='give'&&b.ticks.map(t=><i key={t.kind} className={`cs-vb-tick cs-vb-tick--${t.kind}`} style={{left:`${t.pct}%`}} title={`${t.kind} ${t.bar}×`}/>)}</span><span className="cs-vb-free">{side.beside.map(p=><span key={p.id} title={`${p.name} · ${p.value>0?number(p.value):'replacement level'}`}><PlayerChip player={p} bare/></span>)}</span></div>
 return <span className="cs-vb">{bar('give',b.give)}{bar('get',b.get)}<span className="cs-vb-foot"><small>{ACCEPT[b.label]} · unproven</small><span className="cs-vb-dots" title={`${ACCEPT[b.label]} · acceptance-v1, unvalidated`} aria-label={ACCEPT[b.label]}>{b.dots.map((d,i)=><i key={i} className={`cs-vb-dot cs-vb-dot--${d}`}/>)}</span>{b.ratio!=null&&<small>{b.ratio.toFixed(2)}×</small>}{b.fills.length>0&&<span className="cs-chip cs-tone--success">Fills {b.fills.join('/')}</span>}</span></span>}
const legalLabel=legal=>legal===true?'legal':legal===false?'illegal':'unverified'
// Our gain against theirs, diverging from the middle under the Us and Them numbers.
function GainBar({trade}){const g=gainBalance(trade);if(!g)return null;return <span className="cs-gb" title="Us (Courtside) vs them (ESPN), points a week"><i className={`cs-gb-us${g.ours<0?' cs-gb--neg':''}`} style={{width:`${g.oursPct/2}%`}}/><i className={`cs-gb-them${g.theirs<0?' cs-gb--neg':''}`} style={{width:`${g.theirsPct/2}%`}}/></span>}
// Both sides on the player axes strip, give then get, one compact bar strip per player under one shared
// axis header per side, so the labels read once per trade.
function TradeAxes({trade,lenses}){return <span className="cs-trade-axes">{[['give',trade.give],['get',trade.get]].map(([k,players])=><span key={k} className={`cs-trade-axes-side cs-trade-axes--${k}`}><span className="cs-trade-axes-player"><i className="cs-trade-axes-face" aria-hidden="true"/><AxesHeader/></span>{(players||[]).map(p=><span key={p.id} className="cs-trade-axes-player"><PlayerChip player={p} bare/><PlayerAxes player={p} lenses={lenses} compact labels={false}/></span>)}</span>)}</span>}
export function SendOutTrade({trade,notes,lenses=[],eye,forecast,roster,rule,variants=[],teams}){
 const gains=tradeGains(trade),gate=tradeGate(trade),odds=trade.private_odds
 const shape=trade.shape_label||trade.shape||`${trade.give?.length||0}-for-${trade.get?.length||0}`
 const marketPrice=Number.isFinite(trade.our_price_gain),injuryPrice=Number.isFinite(trade.injury_price_gain)
 const who=[`for ${surnames(trade.give,roster)}`,partnerName(trade,teams),trade.our_drop&&shape,
  variants.length>0&&`${variants.length} other way${variants.length===1?'':'s'}`].filter(Boolean).join(' · ')
 return <details className="cs-mv" id={rowId.trade(trade)}>
  <summary>
   <span className="cs-mv-what cs-trade-what">
    <span title={`${trade.get.map(p=>p.name).join(' + ')} · ${shape}`}>{getNames(trade.get)}</span>
    <small title={`Give ${trade.give.map(p=>p.name).join(' + ')} · ${trade.partner_team_name||'partner unknown'} · gate ${gate.label}: ${gate.reason}`}>
     {gate.label!=='Pass'&&(!trade.partner_playoff_loss||partnerPointsLoss(trade))&&<span className={`cs-chip cs-tone--${gate.label==='Odds ↓'?'home':'danger'}`}>{partnerPointsLoss(trade)||CHIP[gate.label]||gate.label}</span>} {who}
    </small>
   </span>
   <b title="Our Courtside points per week">{gains.ours===null?'Blocked':signedFantasy(gains.ours)}</b>
   <span className="cs-mv-alt" title="Their ESPN points per week">{gains.theirs===null?'Blocked':signedFantasy(gains.theirs)}</span>
   <GainBar trade={trade}/>
  </summary>
  <div className="cs-reveal">
   <ValueBalance trade={trade}/><TradeAxes trade={trade} lenses={lenses}/>
   {trade.partner_playoff_loss&&<small className="cs-tone--danger">{partnerLossText(trade.partner_playoff_loss)}</small>}
   {odds&&!trade.partner_playoff_loss&&Number.isFinite(odds.partner_before)&&Number.isFinite(odds.partner_after)&&
    <small>Partner private playoff odds {number(odds.partner_before)}% → {number(odds.partner_after)}%</small>}
   {(trade.price_disagreement||[]).map(note=><small key={note}>{note}</small>)}
   {(marketPrice||injuryPrice)&&<small>Our price {marketPrice?trade.our_price_gain.toFixed(1):'?'} /g · injury history {injuryPrice?trade.injury_price_gain.toFixed(1):'?'} /g</small>}
   <TradeDetail trade={trade} notes={notes} lenses={lenses} eye={eye} forecast={forecast} rule={rule}/>
   {variants.length>0&&<div className="cs-mv-variants"><b>{variantsHeading(trade,variants)}</b>{variants.map(v=><SendOutTrade key={packageId(v.trade)} trade={v.trade} notes={notes} lenses={lenses} eye={eye} forecast={forecast} roster={roster} rule={rule} teams={teams}/>)}</div>}
  </div>
 </details>
}
// Next-weeks horizon: pending offers and the board in one ranking (us Courtside, them ESPN, per week).
// The best row and every pending offer lead; the rest of the same ranking opens in a sheet. The pass rule
// is said once, with the full list, only when every passing board row shares it; otherwise each row keeps its own.
export function TradeMoves({data,error,teams,roster,eye,now}){const blocked=error||data?.error||data?.stale,offerError=error||data?.incoming_error,{rows:all,offers}=tradeMoveRows(data,now,{board:!blocked,offers:!offerError}),rows=shownTradeRows(all),passes=new Set(rows.flatMap(r=>[r,...r.variants]).filter(r=>r.trade&&!r.offer).map(r=>tradeGate(r.trade)).filter(g=>g.label==='Pass').map(g=>g.reason)),rule=passes.size===1?[...passes][0]:null,more=rows.filter((r,i)=>i>0&&!r.offer),note=rule&&<small className="cs-mv-note">Rows without a chip pass the {rule.replace(/^App rule · /,'app rule: ')}</small>
 const row=r=>r.offer?<Offer key={`offer:${r.offer.id}`} offer={r.offer} boardTrade={r.trade} teams={teams} roster={roster} eye={eye} onBoard={!!r.trade}><Variant trade={r.trade||r.offer} notes={data.scouting}/></Offer>:<SendOutTrade key={packageId(r.trade)} trade={r.trade} notes={data.scouting} lenses={data.player_lenses} eye={eye} forecast={data.season_forecast?.label} roster={roster} rule={more.length?rule:null} variants={r.variants} teams={teams}/>
 return <><div className="cs-moves-head"><b>Trade ideas</b><small title="Our Courtside points per week">Us</small><small title="Their ESPN points per week">Them</small><small className="cs-moves-meta">Points a week, next 4 weeks ({dates(data?.horizon)}) · <OfferStatus data={data} error={error} count={offers}/></small></div>
 {!data&&!error?null:blocked&&(String(data?.error||'').startsWith('Roster membership changed')&&!error?<small className="cs-muted cs-block">Trade ideas update after the next trade run, for today's roster</small>:<Blocked reason={error||data.error||data.stale_reason||'Trade snapshot stale'}/>)}
 {rows.filter((r,i)=>i===0||r.offer).map(row)}
 {more.length>0&&<div className="cs-sheetrows cs-mv-more"><SheetRow title="More trade ideas" detail="Pass our checks, smaller gains" meta={more.length} sheetTitle={`More trade ideas · ${more.length}`}><div className="cs-movelist">{more.map(row)}</div>{note}</SheetRow></div>}
 {data&&!blocked&&!rows.length&&<span className="cs-muted cs-mv-empty">No trade passes our checks right now</span>}
 </>}
// Where trade ideas come from. Every Moves trade or offer row opens a preloaded workbench, so the blank
// one also lets us build a package from the recovery list.
export function TradeSearch({data,error,now}){const blocked=error||data?.error||data?.stale;if(!data||blocked)return null;const merged=tradeMoveRows(data,now,{offers:!data.incoming_error}).rows;return <SheetRow title="Find a trade" detail="What other teams need"><TradeExplore data={data}/><small className="cs-muted">Playoffs ×{data.playoff_weighting?.weight??2}</small><ConsolidationBoard lens={data.consolidation} onExplore={row=><Variant trade={row} notes={data.scouting}/>}/><TradeReturnBoard lens={data.trade_return}/>{(!merged.length||data.trade_return?.players?.length>0)&&<Lazy summary="Custom trade"><TradeWorkbench notes={data.scouting}/></Lazy>}</SheetRow>}
