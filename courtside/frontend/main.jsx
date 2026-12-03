import React,{useDeferredValue,useEffect,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {routeFromHash} from './matchup-navigation.js'
import PageBoundary from './PageBoundary'
import Home from './Home'
import League from './League'
import PunditsPage from './PunditsPage'
import Plan from './Plan'
import MatchupDetail from './MatchupDetail'
import {UpdatedProvider} from './Updated'
import {Header} from './Header'
import Settings from './Settings'
import Kit from './ui/Kit'
import {isSwipe,ownsGesture,scrolledSideways,sidewaysScrollers,swipeTarget} from './swipe.js'
import {analyticsFeed} from './analytics-feed.js'
import About from './About'
import Pager,{PAGES,usePager} from './Pager'
import './shell.css'
const pager=usePager()
function App(){
 const [route,setRoute]=useState(()=>routeFromHash(location.hash))
 useEffect(()=>{const change=()=>setRoute(routeFromHash(location.hash));addEventListener('hashchange',change);return()=>removeEventListener('hashchange',change)},[])
 useEffect(()=>{
  let start=null
  const down=e=>{start=e.touches.length===1&&!ownsGesture(e.target)?{x:e.touches[0].clientX,y:e.touches[0].clientY,scrollers:sidewaysScrollers(e.target)}:null}
  const up=e=>{
   if(!start)return
   const t=e.changedTouches[0],dx=t.clientX-start.x,dy=t.clientY-start.y,{scrollers}=start;start=null
   if(!isSwipe(dx,dy)||scrolledSideways(scrollers))return
   const next=swipeTarget(route,dx,analyticsFeed('/api/simulation').getSnapshot().data)
   if(next)location.hash=next
  }
  addEventListener('touchstart',down,{passive:true});addEventListener('touchend',up,{passive:true})
  return()=>{removeEventListener('touchstart',down);removeEventListener('touchend',up)}
 },[route])
 // The tab bar takes a tap at once; the page behind it renders as an interruptible deferred update, so a
 // second tap is never stuck behind the first page's render (snappy-v1, 2026-11-22).
 const shown=useDeferredValue(route)
 useEffect(()=>{scrollTo(0,0)},[shown.view,shown.key])
 if(route.view==='Kit')return <Kit/>
 const views={Home,Plan,League,Pundits:PunditsPage,About,Settings},View=views[shown.view]||Home
 const paged=pager&&PAGES.includes(shown.view)
 // Home and League share one feed count, so the pager keeps one provider and stays mounted across swipes.
 return <UpdatedProvider key={paged?'pager':shown.view} view={shown.view}><div className={paged?'cs-shell cs-paged':'cs-shell'}><Header view={route.view}><main data-pending={shown!==route||undefined}>{paged?<Pager view={shown.view} views={views}/>:<PageBoundary key={`${shown.view}-${shown.week}-${shown.key}`}>{shown.view==='Matchup'?<MatchupDetail week={shown.week} matchupKey={shown.key}/>:<View/>}</PageBoundary>}</main></Header></div></UpdatedProvider>
}
createRoot(document.getElementById('root')).render(<App/> )
