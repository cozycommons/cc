const credited_games=['2026-11-06','2026-11-07']
export const twoStarts=step=>({...step,credited_games})
export const corrected=(...ids)=>({source:'autopilot',values:Object.fromEntries(ids.map(id=>[id,30]))})
export function withPath(candidate){
 const adds=candidate.adds||[candidate.add],drops=candidate.drops||[candidate.drop]
 return {...candidate,path:{steps:adds.map((add,i)=>twoStarts({add,drop:drops[i]}))}}
}
