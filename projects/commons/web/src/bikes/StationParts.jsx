import React from 'react';
import { Bike, CircleHelp, ShieldCheck, SquareParking, TriangleAlert, Zap } from 'lucide-react';
import { mins, odds, reportedLabel } from './live.js';

const LABELS = { go: 'Go', likely: 'Likely', risky: 'Risky', skip: 'Unlikely', unknown: 'Not reporting' };
const sentence = (text) => `${text[0].toUpperCase()}${text.slice(1)}`;

// The API's own thresholds, for odds that come without a verdict (trip legs).
export const toneOf = (p) => (p == null ? 'unknown' : p >= 0.9 ? 'go' : p >= 0.7 ? 'likely' : p >= 0.4 ? 'risky' : 'skip');

// What a station is, in a word. "Wait" is advice, so only where waiting is the recommendation.
export function verdictOf(station, waitHere = false) {
  const tone = station.verdict?.tone ?? 'unknown';
  if (station.status === 'closed') return { tone, label: 'Closed' };
  if ((station.status === 'empty' || station.status === 'full') && tone !== 'likely') {
    if (waitHere && station.wait_min != null) return { tone: 'risky', label: 'Wait' };
    return { tone, label: station.status === 'full' ? 'Full' : 'Empty' };
  }
  return { tone, label: LABELS[tone] };
}

export function VerdictPill({ station, waitHere = false }) {
  const { tone, label } = verdictOf(station, waitHere);
  return <span className={`bk-badge bk-tone--${tone}`}>{label}</span>;
}

export const NOUN = { bike: 'bike', ebike: 'e-bike', dock: 'dock' };
const LASTS = { bike: 'a bike lasts', ebike: 'an e-bike lasts', dock: 'a dock stays open' };
const RETURNS = { bike: 'a bike is back in time', ebike: 'an e-bike is back in time', dock: 'a dock opens in time' };

// The arrival odds in words: one lasts, or one is back in time, or when the next one comes.
export function arrivalOdds(station, need) {
  const gone = station.status === 'empty' || station.status === 'full';
  if (gone && (station.chance ?? 0) < 0.05) {
    return station.wait_min == null ? 'Rarely any at this hour' : `Next ${NOUN[need]} in about ${mins(station.wait_min)}`;
  }
  if (station.chance == null) return 'No live odds';
  return `${sentence(odds(station.chance))} ${(gone ? RETURNS : LASTS)[need]}`;
}

// "Get a bike" can mean paying e-bike rates: say so when few classic bikes are left among them.
export function classicCue(station, need) {
  if (need !== 'bike' || !station.ebikes) return null;
  const classic = Math.max(0, station.bikes - station.ebikes);
  if (classic === 0) return 'E-bikes only';
  if (station.ebikes < 3) return null;
  return classic === 1 ? 'Only 1 classic' : classic === 2 ? 'Mostly e-bikes' : null;
}

export function OddsPill({ p, children }) {
  const tone = toneOf(p);
  const Icon = tone === 'unknown' ? CircleHelp : tone === 'risky' || tone === 'skip' ? TriangleAlert : ShieldCheck;
  return (
    <span className={`bk-odds bk-tone--${tone}`}>
      <Icon size={13} aria-hidden="true" />
      {children ?? (p == null ? 'No live odds yet' : `${sentence(odds(p))} on arrival`)}
    </span>
  );
}

export function Counts({ station, need }) {
  const items = [
    ['bike', Bike, Math.max(0, station.bikes - station.ebikes), 'Classic'],
    ['ebike', Zap, station.ebikes, 'E-bikes'],
    ['dock', SquareParking, station.open_docks, 'Docks'],
  ];
  // Without the E-bike filter either kind will do, so both counts light up.
  const active = need === 'bike' ? ['bike', 'ebike'] : [need];
  const cue = classicCue(station, need);
  return (
    <>
      <div className="bk-stats" role="group" aria-label="Live station counts">
        {items.map(([key, Icon, count, label]) => (
          <div key={key} className={`bk-stat bk-stat--${key}${active.includes(key) ? ' is-active' : ''}`}>
            <Icon size={15} aria-hidden="true" /><b>{count}</b><span>{label}</span>
          </div>
        ))}
      </div>
      {cue && <p className="bk-cue"><Zap size={13} aria-hidden="true" />{cue}</p>}
    </>
  );
}

// Reasons to doubt the counts: broken docks, and a station that stopped reporting.
export function StationWarnings({ station }) {
  const silent = station.status === 'unknown';
  if (!silent && !station.docks_disabled) return null;
  return (
    <ul className="bk-warnings">
      {silent && (
        <li className="is-stale"><TriangleAlert size={14} aria-hidden="true" />
          {station.reported_s != null ? `${reportedLabel(station.reported_s)}: counts may be wrong` : 'Not reporting: counts may be wrong'}
        </li>
      )}
      {station.docks_disabled > 0 && (
        <li><TriangleAlert size={14} aria-hidden="true" />{station.docks_disabled} broken</li>
      )}
    </ul>
  );
}
