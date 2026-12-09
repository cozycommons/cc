import React,{useState} from 'react'
import {stepActionsView,lockLabel} from './step-action.js'
// The owner's next move on one swap: its status, the lock, ESPN's add/drop page with both players
// preselected, and the preview command. ESPN still asks to confirm; the server submits nothing. nextDay: after
// today's lock. ESPN's rosterfix takes its scoring period from the league (transactionScoringPeriod), not the
// URL, so the same link files the move for tomorrow and ESPN's confirmation names the effective date.
export default function StepActions({step,radar,since,now=Date.now(),nextDay=false}){
 const [copied,setCopied]=useState(''),{status:s,url,command,lock}=stepActionsView(step,radar,{now,since,nextDay})
 const copy=async()=>{try{await navigator.clipboard.writeText(command);setCopied('Copied')}catch{setCopied('Copy unavailable')}}
 return <div className="cs-step-act"><span className={`cs-chip cs-tone--${s.tone}`}>{s.label}</span>{s.reason&&<small>{s.reason}</small>}{Number.isFinite(lock)&&<small>Locks {lockLabel(lock,now)}</small>}
  {url&&<a className="cs-step-espn" href={url} target="_blank" rel="noopener noreferrer" title={`Add ${step.add.name}, drop ${step.drop.name} on ESPN${nextDay?'; ESPN makes it effective tomorrow':''}; you confirm there`}>Open in ESPN</a>}
  {command&&<button type="button" onClick={copy} title={command}>{copied||'Copy command'}</button>}</div>
}
