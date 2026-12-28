import React from 'react';
import { comparisonText } from './tapeEvidence.js';
import { formatMapTitle } from './coachMaps.js';

function share([won, total]) {
  return total ? Math.round((100 * won) / total) : 0;
}

export default function CoachTrendChart({ trends = [] }) {
  const recent = (Array.isArray(trends) ? trends : []).filter((t) => t.duels_you?.[1] && t.duels_lobby?.[1]).slice(-12);
  if (recent.length < 2) return null;

  const width = 500;
  const height = 185;
  const padL = 42;
  const padR = 16;
  const padT = 16;
  const padB = 34;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;
  const maxY = 100;

  const xAt = (i) => padL + (i / (recent.length - 1)) * innerW;
  const yAt = (v) => padT + innerH - (Math.max(0, Math.min(maxY, v)) / maxY) * innerH;
  const pathFor = (key) =>
    recent.map((t, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(share(t[key])).toFixed(1)}`).join(' ');
  const labelStep = recent.length > 6 ? Math.ceil(recent.length / 5) : 1;

  return (
    <figure className="coach-trend-chart" aria-label="Duels won per game, you against the other players in that game">
      <div className="coach-trend-legend">
        <span className="coach-legend-item">
          <i className="coach-legend-dot is-hs" />
          You: duels won %
        </span>
        <span className="coach-legend-item">
          <i className="coach-legend-dot is-mv" />
          Rest of the lobby
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="coach-trend-svg" aria-hidden="true">
        {[0, 50, 100].map((tick) => (
          <g key={tick}>
            <line x1={padL} y1={yAt(tick)} x2={width - padR} y2={yAt(tick)} stroke="var(--coach-line)" strokeWidth="1" />
            <text x={padL - 8} y={yAt(tick) + 4} textAnchor="end" fontSize="12.5" fill="var(--coach-muted)">
              {tick}%
            </text>
          </g>
        ))}
        <path d={pathFor('duels_lobby')} fill="none" stroke="var(--coach-terra)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" opacity="0.8" />
        <path d={pathFor('duels_you')} fill="none" stroke="var(--coach-moss)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        {recent.map((t, i) => {
          const cx = xAt(i);
          const you = share(t.duels_you);
          const lobby = share(t.duels_lobby);
          const proof = comparisonText(t.duels_p, t.duels_you[1]);
          const showLabel =
            recent.length <= 6 || i === recent.length - 1 || (i % labelStep === 0 && recent.length - 1 - i > labelStep / 2);
          const anchor = i === recent.length - 1 ? 'end' : i === 0 ? 'start' : 'middle';
          return (
            <g key={t.match_id || i}>
              <circle cx={cx} cy={yAt(lobby)} r="4" fill="var(--coach-surface)" stroke="var(--coach-terra)" strokeWidth="2">
                <title>{`${formatMapTitle(t.map_id)} · lobby ${lobby}% of ${t.duels_lobby[1]} duels · ${proof}`}</title>
              </circle>
              <circle cx={cx} cy={yAt(you)} r="4.5" fill="var(--coach-surface)" stroke="var(--coach-moss)" strokeWidth="2.4">
                <title>{`${formatMapTitle(t.map_id)} · you ${t.duels_you[0]} of ${t.duels_you[1]} duels (${you}%) · ${proof}`}</title>
              </circle>
              {showLabel && (
                <text x={cx} y={height - 10} textAnchor={anchor} fontSize="12.5" fill="var(--coach-muted)">
                  {formatMapTitle(t.map_id).slice(0, 8)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
