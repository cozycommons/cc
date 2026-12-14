import React from 'react';
import { formatMapTitle } from './coachMaps.js';

/**
 * Lightweight Cozy Wabi SVG trend chart for Headshot % (moss) and Moving Shot % (terracotta).
 * Zero external chart dependencies; renders cleanly at any viewport width.
 */
export default function CoachTrendChart({ trends = [] }) {
  if (!Array.isArray(trends) || trends.length < 2) return null;

  const recent = trends.slice(-12);
  const width = 500;
  const height = 185;
  const padL = 42;
  const padR = 16;
  const padT = 16;
  const padB = 34;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const allVals = recent.flatMap((t) => [Number(t.headshot_pct || 0), Number(t.moving_shot_pct || 0), 20]);
  const maxY = Math.max(40, Math.ceil(Math.max(...allVals) / 10) * 10);

  const xAt = (i) => padL + (recent.length === 1 ? innerW / 2 : (i / (recent.length - 1)) * innerW);
  const yAt = (v) => padT + innerH - (Math.max(0, Math.min(maxY, v)) / maxY) * innerH;

  const pathFor = (key) =>
    recent.map((t, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(Number(t[key] || 0)).toFixed(1)}`).join(' ');

  const hsPath = pathFor('headshot_pct');
  const mvPath = pathFor('moving_shot_pct');
  const gridTicks = [0, Math.round(maxY / 2), maxY];
  const targetY = yAt(20);
  const labelStep = recent.length > 6 ? Math.ceil(recent.length / 5) : 1;

  return (
    <figure className="coach-trend-chart" aria-label="Headshot and moving shot trend across recent matches">
      <div className="coach-trend-legend">
        <span className="coach-legend-item">
          <i className="coach-legend-dot is-hs" />
          Headshot % (higher is better)
        </span>
        <span className="coach-legend-item">
          <i className="coach-legend-dot is-mv" />
          Moving Shot % (target &lt; 20%)
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="coach-trend-svg" aria-hidden="true">
        {gridTicks.map((tick) => {
          const y = yAt(tick);
          return (
            <g key={tick}>
              <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="#ddd0bc" strokeWidth="1" />
              <text x={padL - 8} y={y + 4} textAnchor="end" fontSize="12.5" fill="#6d5e52">
                {tick}%
              </text>
            </g>
          );
        })}

        {/* 20% moving-shot goal reference line */}
        <line
          x1={padL}
          y1={targetY}
          x2={width - padR}
          y2={targetY}
          stroke="#b76845"
          strokeWidth="1"
          strokeDasharray="4 4"
          opacity="0.55"
        />

        <path d={hsPath} fill="none" stroke="#546b47" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        <path d={mvPath} fill="none" stroke="#b76845" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />

        {recent.map((t, i) => {
          const cx = xAt(i);
          const hs = Number(t.headshot_pct || 0);
          const mv = Number(t.moving_shot_pct || 0);
          const label = formatMapTitle(t.map_id).slice(0, 8);
          const showLabel =
            recent.length <= 6 ||
            i === recent.length - 1 ||
            (i % labelStep === 0 && recent.length - 1 - i > labelStep / 2);
          const anchor = i === recent.length - 1 ? 'end' : i === 0 ? 'start' : 'middle';
          return (
            <g key={t.match_id || i}>
              <circle cx={cx} cy={yAt(hs)} r="4" fill="#faf6ee" stroke="#546b47" strokeWidth="2.2">
                <title>{`${formatMapTitle(t.map_id)} · HS ${hs}%`}</title>
              </circle>
              <circle cx={cx} cy={yAt(mv)} r="4" fill="#faf6ee" stroke="#b76845" strokeWidth="2.2">
                <title>{`${formatMapTitle(t.map_id)} · Moving ${mv}%`}</title>
              </circle>
              {showLabel && (
                <text x={cx} y={height - 10} textAnchor={anchor} fontSize="12.5" fill="#6d5e52">
                  {label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
