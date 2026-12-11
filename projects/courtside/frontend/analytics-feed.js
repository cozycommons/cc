// Shared lifecycle for explicit read-only API feeds. The environment is injectable
// so request pacing, the saved head start, focus refresh and cancellation can be verified without a DOM.
// Requests revalidate (ETag/304) instead of redownloading; a failed refresh only reports an error once the
// data it would replace is past its fresh_until, so a phone's dropped request is not a late banner.
import {readFeed,writeFeed} from './feed-store.js'
export function createAnalyticsFeed(url,environment={}) {
 const env=()=>({fetch:globalThis.fetch,window:globalThis.window,document:globalThis.document,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval,now:Date.now,read:readFeed,write:writeFeed,interval:60000,...environment})
 let state={data:null,error:null,refreshing:false,loaded:false},controller=null,timer=null,etag=null,refreshAfter=false
 const listeners=new Set()
 // A patch that changes nothing never reaches a listener: each one re-renders a whole page (snappy-v1, 2026-11-22).
 const emit=patch=>{if(Object.keys(patch).every(k=>Object.is(state[k],patch[k])))return;state={...state,...patch};for(const listener of listeners)listener(state)}
 // A background revalidation stays silent; only a load with nothing on screen shows as refreshing. An overdue
 // feed therefore reads late while it revalidates, which it is.
 async function refresh() {
  if(controller||env().document?.hidden||env().document?.visibilityState==='hidden')return
  const request=new AbortController();controller=request;if(!state.data)emit({refreshing:true})
  try {
   const response=await env().fetch.call(globalThis,url,{signal:request.signal,cache:'no-cache'})
   // The browser turns the server's 304 into a 200 with the cached body; the unchanged ETag says the same thing,
   // so an unchanged feed skips the parse, the re-render and the storage write.
   const tag=response.headers?.get?.('ETag')||null
   if(state.data&&(response.status===304||(tag&&tag===etag))){emit({error:null,loaded:true});return}
   if(!response.ok)throw Error('Unavailable')
   const data=await response.json()
   // A response the API has not reviewed (a snapshot from before move review) never replaces data or renders moves.
   if(env().accept&&!env().accept(data)){if(!request.signal.aborted)emit({error:'Moves not reviewed yet; retrying.',loaded:true});return}
   if(!request.signal.aborted){etag=tag;emit({data,error:null,loaded:true});env().write(url,data)}
  }catch(error){
   if(error.name==='AbortError'||request.signal.aborted)return
   if(state.data&&!state.error&&env().now()<Date.parse(state.data.fresh_until))return
   emit({error:'Refresh failed; showing the last saved result.',loaded:true})
  }
  finally{if(controller===request){controller=null;emit({refreshing:false});if(refreshAfter){refreshAfter=false;refreshObserved()}}}
 }
 function refreshObserved() {
  if(!listeners.size)return
  if(controller){refreshAfter=true;return}
  return refresh()
 }
 const focus=()=>refresh()
 function subscribe(listener) {
  listeners.add(listener)
  if(listeners.size===1){
   env().window.addEventListener('focus',focus);env().document.addEventListener('visibilitychange',focus)
   timer=env().setInterval.call(globalThis,refresh,env().interval);refresh()
   if(!state.data)env().read(url).then(saved=>{if(saved&&!state.data&&(!env().accept||env().accept(saved)))emit({data:saved,loaded:true})},()=>{})
  }
  return()=>{
   listeners.delete(listener)
   if(!listeners.size){env().clearInterval.call(globalThis,timer);controller?.abort();controller=null;refreshAfter=false;state={...state,refreshing:false};env().window.removeEventListener('focus',focus);env().document.removeEventListener('visibilitychange',focus)}
  }
 }
 return {getSnapshot:()=>state,subscribe,refresh,refreshObserved}
}
const feeds=new Map()
// Routes whose moves the API reviews (swap_display): accept only a stamped response.
export const REVIEWED={'/api/radar':data=>!!data?.move_review,'/api/plan':data=>!!data?.move_review}
export function analyticsFeed(url) {
 if(!feeds.has(url))feeds.set(url,createAnalyticsFeed(url,url==='/api/update-progress'
  ?{interval:5000,read:async()=>null,write:()=>{}}:{accept:REVIEWED[url]}))
 return feeds.get(url)
}
