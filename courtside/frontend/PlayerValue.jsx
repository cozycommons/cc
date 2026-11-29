import React from 'react'
import {edgeLines} from './player-value-view.js'
// Shadow scorecard; collapsed. Per-move shadow differences show in each move's evidence.
export default function PlayerValue({card}){const {claim,lines}=edgeLines(card);return <details className="cs-muted"><summary>Player value v1 · shadow</summary><div className="cs-reveal"><b>{claim}</b>{lines.map(l=><span key={l}>{l}</span>)}<small>Unvalidated · not in decisions, rankings or odds</small></div></details>}
