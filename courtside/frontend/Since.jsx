import React,{useEffect,useState} from 'react'
import {seenSnapshot,sinceParts,readSeen,writeSeen} from './since-view.js'
// Home's first line: what changed since this browser last saw Home. The baseline is read once on
// mount, then every complete load becomes the next visit's baseline. Hidden on a first visit or no change.
export default function Since({simulation,today,runs}){const [prev]=useState(readSeen),cur=seenSnapshot({simulation,today,runs}),parts=sinceParts(prev,cur,runs),key=cur&&JSON.stringify({...cur,at:0})
 useEffect(()=>{if(cur)writeSeen(cur)},[key])
 if(!parts.length)return null
 return <p className="cs-since" role="status" title={`Since ${new Date(prev.at).toLocaleString([],{weekday:'short',hour:'numeric',minute:'2-digit'})}`}><b>Since you last looked</b> {parts.slice(0,5).join(' · ')}</p>}
