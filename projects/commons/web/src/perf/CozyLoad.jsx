import React from 'react';
import IncidentStamp from './IncidentStamp.jsx';
import './cozy-load.css';

const STEPS = ['connect', 'download', 'warm'];
const SLOW = 'Still loading. Slow internet can make this take a minute.';

export const isIncident = (load) => ['stuck', 'error'].includes(load?.status);

export default function CozyLoad({load, steps = STEPS, slowText = SLOW, children}) {
  const at = Math.max(0, steps.indexOf(load.stage));
  const waiting = load.status !== 'loading';
  return (
    <div className="cozy-load">
      <div role="status">
        <p>{load.text}</p>
        {load.detail && <p className="cozy-load-detail">{load.detail}</p>}
        {waiting && <p className="cozy-load-detail">{slowText}</p>}
      </div>
      <div className="cozy-load-steps" aria-hidden="true">
        {steps.map((step, index) => (
          <i key={step} data-step={index < at ? 'done' : index === at ? 'now' : 'next'}>
            {index === at && load.percent !== null && <b style={{width: `${load.percent}%`}} />}
          </i>
        ))}
      </div>
      {children}
      {isIncident(load) && <IncidentStamp code={load.code} at={load.at} />}
    </div>
  );
}
