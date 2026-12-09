import {useEffect,useState,useCallback} from 'react'
import {analyticsFeed} from './analytics-feed.js'
export function useAnalyticsFeed(url) {
 const [saved,setSaved]=useState(()=>({url,state:analyticsFeed(url).getSnapshot()}))
 const refresh=useCallback(()=>analyticsFeed(url).refresh(),[url])
 useEffect(()=>{
  const feed=analyticsFeed(url)
  const unsubscribe=feed.subscribe(state=>setSaved({url,state}))
  setSaved({url,state:feed.getSnapshot()})
  return unsubscribe
 },[url])
 // Package queries change URLs; never flash the preceding package's result.
 return {...(saved.url===url?saved.state:analyticsFeed(url).getSnapshot()),refresh}
}
