import React, { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { getJson } from './live.js';

const IN = '#2a78d6';
const OUT = '#eb6834';
const W = 640, H = 190, LEFT = 40, MID = 88, HALF = 70;
const SLOT = (W - LEFT - 8) / 24;
const hourName = (h) => `${h % 12 || 12} ${h % 24 < 12 ? 'AM' : 'PM'}`;
// A net change under one bike an hour is noise, not a habit.
const MIN_NET = 1;

// The strongest run of hours moving one way: [first hour, hour after the last, bikes in all].
export function strongestRun(net, sign) {
  const floor = Math.max(MIN_NET, 0.25 * Math.max(...net.map((n) => n * sign)));
  let best = null, run = null;
  net.forEach((n, h) => {
    if (n * sign >= floor) {
      run = run ? [run[0], h + 1, run[2] + n * sign] : [h, h + 1, n * sign];
      if (!best || run[2] > best[2]) best = run;
    } else run = null;
  });
  return best;
}

export function habit(net) {
  const say = (word, run) => run && `${word} ${hourName(run[0])}–${hourName(run[1])} (about ${Math.round(run[2])} bikes)`;
  const parts = [say('loses bikes', strongestRun(net, -1)), say('gains bikes', strongestRun(net, 1))].filter(Boolean);
  return parts.length ? `Usually ${parts.join(' and ')}.` : 'Bikes in and out usually balance at every hour.';
}

// Bikes in minus bikes out, hour by hour: when this station usually empties or fills up.
export default function StationHours({ station, weekend, hour }) {
  const [data, setData] = useState(null);
  const [hover, setHover] = useState(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setData(null);
    setFailed(false);
    getJson(`stations/${encodeURIComponent(station)}/hours`).then((body) => {
      if (!live) return;
      if (Array.isArray(body?.arrivals) && Array.isArray(body?.departures)) setData(body);
      else setFailed(true);
    }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [station, attempt]);
  if (failed) {
    return (
      <p className="bk-fresh is-warn" role="alert">
        <span>Could not load when this station fills and empties.</span>
        <button type="button" className="bk-fresh__refresh" onClick={() => setAttempt((n) => n + 1)}>
          <RefreshCw size={16} aria-hidden="true" /> Retry
        </button>
      </p>
    );
  }
  if (!data) return <p className="cc-caption" role="status">Loading typical hours…</p>;
  const net = Array.from({ length: 24 }, (_, h) => data.arrivals[24 * weekend + h] - data.departures[24 * weekend + h]);
  const top = Math.max(MIN_NET, Math.ceil(Math.max(...net.map(Math.abs))));
  const shown = hover ?? hour;
  const signed = (n) => `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(1)}`;
  return (
    <div className="bk-hours">
      <p className="bk-hours__habit">{habit(net)}</p>
      <ul className="bk-legend">
        <li><i style={{ background: IN }} />Gains bikes</li>
        <li><i style={{ background: OUT }} />Loses bikes</li>
      </ul>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Net bikes per hour on a ${weekend ? 'weekend' : 'weekday'}. ${habit(net)}`}
        onPointerLeave={() => setHover(null)}>
        {[top, 0, -top].map((v) => (
          <g key={v}>
            <line className="bk-grid" x1={LEFT} x2={W - 8} y1={MID - (v / top) * HALF} y2={MID - (v / top) * HALF} />
            <text className="bk-axis" x={LEFT - 6} y={MID - (v / top) * HALF + 4} textAnchor="end">{v > 0 ? `+${v}` : v < 0 ? `−${-v}` : 0}</text>
          </g>
        ))}
        {net.map((n, h) => {
          const x = LEFT + h * SLOT;
          const height = (Math.abs(n) / top) * HALF;
          const width = SLOT - 6, r = Math.min(4, height), edge = n >= 0 ? MID - height : MID + height, d = n >= 0 ? 1 : -1;
          return (
            <g key={h} onPointerEnter={() => setHover(h)} onPointerDown={() => setHover(h)}>
              <rect x={x} y={0} width={SLOT} height={H - 20} fill={h === shown ? '#f1f5f9' : 'transparent'} />
              <path fill={n >= 0 ? IN : OUT}
                d={`M${x + 3} ${MID}V${edge + d * r}Q${x + 3} ${edge} ${x + 3 + r} ${edge}H${x + 3 + width - r}Q${x + 3 + width} ${edge} ${x + 3 + width} ${edge + d * r}V${MID}Z`} />
            </g>
          );
        })}
        {[0, 6, 12, 18, 23].map((h) => (
          <text key={h} className="bk-axis" x={h === 23 ? W - 8 : LEFT + (h + 0.5) * SLOT} y={H - 4} textAnchor={h === 23 ? 'end' : 'middle'}>{hourName(h)}</text>
        ))}
      </svg>
      <p className="bk-data">
        <b>{hourName(shown)}</b>: {signed(net[shown])} an hour ({data.arrivals[24 * weekend + shown].toFixed(1)} in, {data.departures[24 * weekend + shown].toFixed(1)} out)
      </p>
      <p className="cc-caption">A year of rides. Bikes moved by van are not counted.</p>
    </div>
  );
}
