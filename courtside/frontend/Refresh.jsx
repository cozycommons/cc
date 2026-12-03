import React,{useEffect,useState} from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {refreshView,refreshFinished} from './refresh-view.js'
// Home's one Refresh now control, beside the Updated time: radar and simulation rerun with fresh
// ESPN reads, then every feed reloads (the same focus event Settings' Run buttons use).
export default function Refresh(){
 const jobs=useAnalyticsFeed('/api/jobs'),[pending,setPending]=useState(false),[error,setError]=useState(''),[requested,setRequested]=useState(null),[now,setNow]=useState(Date.now())
 const row=jobs.data?.jobs?.find(j=>j.name==='refresh'),view=refreshView(row,{now,pending,error,connected:jobs.data?.connected!==false}),retry=Date.parse(row?.retry_at)
 useEffect(()=>{if(!view.busy&&!requested)return;const id=setInterval(()=>{jobs.refresh();setNow(Date.now())},2000);return()=>clearInterval(id)},[view.busy,requested])
 useEffect(()=>{if(!(retry>now))return;const id=setTimeout(()=>setNow(Date.now()),retry-now+500);return()=>clearTimeout(id)},[retry,now])
 useEffect(()=>{if(refreshFinished(row,requested)){setRequested(null);window.dispatchEvent(new Event('focus'))}},[row?.finished_at,row?.busy,requested])
 async function run(){setPending(true);setError('');try{const response=await fetch('/api/jobs/refresh/run',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}),data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error||'Refresh unavailable');setRequested(data.requested_at);await jobs.refresh()}catch(e){setError(e.message||'Refresh unavailable')}finally{setPending(false);setNow(Date.now())}}
 return <button type="button" className="cs-refresh" data-state={view.state} disabled={view.disabled} title={view.title} aria-live="polite" onClick={run}>{view.label}</button>
}
