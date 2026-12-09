import React from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'

export const RELIABILITY_FEED = '/api/reliability'
const basis = '20th percentile of up to 15 settled played games · reliability-v1, unproven'

export function PlayerReliability({id}) {
 const {data,error}=useAnalyticsFeed(RELIABILITY_FEED),sample=data?.players?.[id]
 if(!sample?.games||error)return null
 return <small className="cs-muted cs-block" title={basis}>
  <b>Reliability · unproven</b> · {sample.games} played · {sample.mean.toFixed(1)} FP average · spread {sample.sd.toFixed(1)} SD
  {' · '}{sample.floor.toFixed(1)} FP at the 20th percentile · {Math.round(sample.hit_rate*100)}% at 25+ FP
 </small>
}
