import React,{useEffect,useLayoutEffect,useRef,useState} from 'react'
import {Sheet} from './ui/Sheet'
import {Late} from './Updated'
import UpdateProgress from './UpdateProgress'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {heroOdds} from './MatchupDetail'
import {number} from './ui'
import {activeTab,indicator,pagerProgress} from './nav-indicator.js'
import {PAGES} from './Pager'
// Home links return to Today; on Home they scroll back to the top instead.
const toToday=home=>e=>{if(home){e.preventDefault();(document.querySelector('[data-pane="Home"]')||window).scrollTo({top:0,behavior:matchMedia('(prefers-reduced-motion:reduce)').matches?'instant':'smooth'})}}
// A small ball mark that returns Home.
function Logo({home}){
 return <a className="cs-mark" href="#/home" aria-label="Courtside home" onClick={toToday(home)}><svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><circle cx="11" cy="11" r="10.25" className="cs-mark-ball"/><path className="cs-mark-seam" d="M11 .75v20.5M.75 11h20.5M4 3.75a10 10 0 0 1 0 14.5M18 3.75a10 10 0 0 0 0 14.5"/></svg></a>}
// Settings and About sit one quiet tap away: a ⋯ that opens a sheet listing both.
function More(){const [open,setOpen]=useState(false)
 return <><button type="button" className="cs-more" aria-label="Settings and about" aria-haspopup="dialog" onClick={()=>setOpen(true)}><svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor" aria-hidden="true"><circle cx="2" cy="9" r="1.6"/><circle cx="9" cy="9" r="1.6"/><circle cx="16" cy="9" r="1.6"/></svg></button>
 <Sheet open={open} title="More" onClose={()=>setOpen(false)}><nav className="cs-sheetrows cs-more-list" aria-label="More">{[['#/settings','Settings','Jobs, league rules and captures'],['#/about','About','How the forecasts work']].map(([href,title,detail])=><a key={href} className="cs-sheetrow" href={href} onClick={()=>setOpen(false)}><span className="cs-sheetrow-text"><b>{title}</b><small>{detail}</small></span><span className="cs-sheetrow-chev" aria-hidden="true">›</span></a>)}</nav></Sheet></>}
// Our score and odds over theirs, on every view: a tap returns to Today. Display only, from the same
// simulation feed as Today's hero.
export function ScoreChip({data,home}){
 if(!data?.days?.length)return null
 const {pct}=heroOdds(data)
 return <a className="cs-scorebar" href="#/home" title="Today" aria-label={`Today: ${number(data.scores?.[0])} to ${number(data.scores?.[1])}, ${pct[0]} to ${pct[1]}`} onClick={toToday(home)}>
  <b>{number(data.scores?.[0])}<span className="cs-scorebar-dash">–</span>{number(data.scores?.[1])}</b><small><span className="cs-side-0">{pct[0]}</span><span className="cs-scorebar-dash">–</span><span className="cs-side-1">{pct[1]}</span></small></a>
}
// The tab underline is one bar placed from the touch pager's scroll position, so it moves with the
// finger; without a pager it sits under the routed tab. Views outside the pager show none.
function useTabInk(view){
 const tabs=useRef(null),ink=useRef(null)
 useLayoutEffect(()=>{
  const nav=tabs.current,bar=ink.current,links=[...nav.querySelectorAll('a')],pager=document.querySelector('.cs-pager')
  let progress=PAGES.indexOf(view)
  const draw=()=>{
   bar.hidden=progress<0
   const on=progress<0?-1:activeTab(progress)
   links.forEach((a,i)=>a.toggleAttribute('data-on',i===on))
   if(progress<0)return
   const {left,width}=indicator(progress,links.map(a=>({left:a.offsetLeft,width:a.offsetWidth})))
   bar.style.transform=`translateX(${left}px)`;bar.style.width=`${width}px`
  }
  const scroll=()=>{progress=pagerProgress(pager.scrollLeft,pager.clientWidth,PAGES.length);draw()}
  const resize=new ResizeObserver(pager?scroll:draw)
  resize.observe(nav);if(pager){resize.observe(pager);pager.addEventListener('scroll',scroll,{passive:true});scroll()}else draw()
  return()=>{resize.disconnect();pager?.removeEventListener('scroll',scroll)}
 },[view])
 return [tabs,ink]
}
// The pinned row holds the logo, main tabs, score and menu. The hairline shows once the page scrolls.
export function HeaderBar({view,data}){const [tabs,ink]=useTabInk(view)
 return <div className="cs-nav-row"><Logo home={view==='Home'}/><nav className="cs-nav-tabs" ref={tabs} aria-label="Main">{PAGES.map(v=><a key={v} href={`#/${v.toLowerCase()}`} aria-current={view===v?'page':undefined}>{v}</a>)}<i className="cs-nav-ink" ref={ink} aria-hidden="true"/></nav><div className="cs-nav-slot"><ScoreChip data={data} home={view==='Home'}/></div><More/></div>}
export function Header({view,children}){const [scrolled,setScrolled]=useState(false),{data}=useAnalyticsFeed('/api/simulation')
 useEffect(()=>{const check=e=>{const el=e?.target;if(el?.classList?.contains('cs-pager'))return;setScrolled((el?.classList?.contains('cs-pane')?el.scrollTop:scrollY)>0)};check();addEventListener('scroll',check,{passive:true,capture:true});return()=>removeEventListener('scroll',check,{capture:true})},[])
 return <><header className="cs-nav" data-view={view} data-scrolled={scrolled||undefined}><HeaderBar view={view} data={data}/><UpdateProgress view={view}/><Late/></header>{children}</>}
