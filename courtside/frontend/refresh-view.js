import {clockText} from './ui/state.js'
// Home's Refresh now: the button's text from the server's `refresh` job row (/api/jobs), so a
// reload mid-run still shows progress. The server owns the 2-minute cooldown and the budget ceiling.
const STEP={radar:'Refreshing roster…',simulation:'Refreshing odds…'}
export function refreshView(row,{now=Date.now(),pending=false,error='',connected=true}={}){
 const retry=Date.parse(row?.retry_at),cooling=Number.isFinite(retry)&&retry>now,next=cooling?` Next refresh after ${clockText(retry,now)}.`:''
 if(pending||row?.busy)return {label:STEP[row?.step]||'Refreshing…',busy:true,disabled:true,state:'busy',title:'Rereading ESPN: free agents and league, then the matchup odds.'}
 if(error)return {label:'Not now',disabled:cooling,state:'failed',title:error+next}
 if(!connected)return {label:'Refresh',disabled:true,state:'idle',title:'Connect one ESPN account first.'}
 if(cooling&&row?.result==='Done')return {label:'Refreshed',disabled:true,state:'done',title:`Fresh ESPN reads at ${clockText(Date.parse(row.finished_at),now)}.${next}`}
 if(cooling&&row?.result==='Failed')return {label:'Refresh failed',disabled:true,state:'failed',title:`${row.reason||'A step did not capture'}.${next}`}
 return {label:'Refresh',disabled:false,state:'idle',title:'Reread ESPN now, skipping cached free agents and league data.'}
}
// A run this tab requested has finished once the row stops running at or after the request.
export const refreshFinished=(row,requestedAt)=>!!requestedAt&&!row?.busy&&Date.parse(row?.finished_at)>=Date.parse(requestedAt)
