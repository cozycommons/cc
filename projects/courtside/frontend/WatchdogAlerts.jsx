import React from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {Card} from './ui'
import {clockText} from './ui/state.js'
// Home lists open alerts; read-time recovery may precede the next watchdog reconciliation. An acknowledged alert
// leaves the banner (owner 2026-11-08) and returns if the check passes and then fails again.
// One row per alert: its name and since when; the raw message and fix command open beneath it.
// Plain titles for watchdog check ids; an unknown id reads as words ("healthy-in-ir" → "Healthy in IR").
const TITLES={deployment:'Deploy is behind main','healthy-in-ir':'Healthy player in IR','auto-lineup':'Lineup job failed','server-workers':'Server worker overdue'}
export const title=name=>TITLES[name]||String(name||'Alert').replace(/[-_]+/g,' ').replace(/\bir\b/gi,'IR').replace(/^./,c=>c.toUpperCase())
const since=t=>{const at=Date.parse(t);return Number.isFinite(at)?`Since ${clockText(at)} · tap for details`:'Tap for details'}
export function AlertsCard({alerts}){const open=(alerts||[]).filter(a=>!a.resolved_at&&!a.acknowledged_at);if(!open.length)return null;return <Card className="cs-alerts" role="alert">{open.map(a=><details key={a.name}><summary><i className="cs-alert-dot" aria-hidden="true"/><span className="cs-alert-text"><b title={a.name}>{title(a.name)}</b><small>{since(a.first_seen)}</small></span><span className="cs-sheetrow-chev" aria-hidden="true">›</span></summary><div className="cs-reveal"><span>{a.message}</span><code>{a.fix}</code></div></details>)}</Card>}
export default function WatchdogAlerts(){const {data}=useAnalyticsFeed('/api/watchdog');return <AlertsCard alerts={data?.alerts}/>}
