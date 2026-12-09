import React,{startTransition,useEffect,useLayoutEffect,useRef,useState} from 'react'
import PageBoundary from './PageBoundary'
import {UpdatedProvider} from './Updated'
import {Loading} from './ui'
export const PAGES=['Home','Plan','League','Pundits']
// Touch screens only: a native pager, so the finger drags the real next page in.
export const usePager=()=>typeof matchMedia==='function'&&matchMedia('(pointer:coarse)').matches
// The primary tabs side by side, each scrolling on its own. The hash stays the route: a tab or back
// button scrolls the pager, and a settled swipe sets the hash.
// Only the open page mounts at first. Its two neighbors (not every tab) mount on the first touch of the
// pager, as an interruptible transition, so a tap is never stuck behind other pages' feeds (snappy-v1,
// 2026-11-22; before, the first touch mounted all four pages at once).
export const neighbors=view=>{const i=PAGES.indexOf(view);return PAGES.filter((_,j)=>Math.abs(j-i)===1)}
export default function Pager({view,views}){
 const ref=useRef(null),shown=useRef(view),mounted=useRef(false),[touched,setTouched]=useState(false)
 shown.current=view
 useEffect(()=>{
  if(touched)return
  const el=ref.current,wake=()=>startTransition(()=>setTouched(true))
  el.addEventListener('touchstart',wake,{passive:true,once:true});el.addEventListener('scroll',wake,{passive:true,once:true})
  return()=>{el.removeEventListener('touchstart',wake);el.removeEventListener('scroll',wake)}
 },[touched])
 const [visited,setVisited]=useState(()=>new Set([view]))
 if(!visited.has(view))setVisited(new Set([...visited,view]))
 useLayoutEffect(()=>{
  const el=ref.current,left=PAGES.indexOf(view)*el.clientWidth
  if(Math.abs(el.scrollLeft-left)>1)el.scrollTo({left,behavior:mounted.current&&!matchMedia('(prefers-reduced-motion:reduce)').matches?'smooth':'instant'})
  mounted.current=true
 },[view])
 useEffect(()=>{
  const el=ref.current;let timer
  const settle=()=>{clearTimeout(timer);timer=setTimeout(()=>{const v=PAGES[Math.round(el.scrollLeft/el.clientWidth)];if(v&&v!==shown.current)location.hash=`#/${v.toLowerCase()}`},120)}
  el.addEventListener('scroll',settle,{passive:true})
  return()=>{clearTimeout(timer);el.removeEventListener('scroll',settle)}
 },[])
 return <div className="cs-pager" ref={ref}>{PAGES.map(v=>{const View=views[v];return <section key={v} className="cs-pane" data-pane={v} inert={v!==view}>{visited.has(v)||touched&&neighbors(view).includes(v)?<UpdatedProvider view={v}><PageBoundary><View/></PageBoundary></UpdatedProvider>:<div className="cs-card"><Loading/></div>}</section>})}</div>
}
