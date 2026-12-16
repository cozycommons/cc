import React from 'react';

const EVIDENCE = { solid: 'Solid', leaning: 'Leaning', 'early call': 'Early call' };
const BETTER = { lower: 'lower is better', higher: 'higher is better', zero: '0 is the head' };

function place(value, [lo, hi]) {
  return Math.max(0, Math.min(100, ((value - lo) / (hi - lo)) * 100));
}

function fmt(value, unit) {
  const digits = unit === 'ms' ? 0 : Math.abs(value) >= 10 ? 1 : 2;
  return `${Number(value).toFixed(digits)}${unit === 'ms' ? ' ms' : unit}`;
}

function pText(p) {
  if (p == null) return 'too few to test';
  return p < 0.01 ? 'p < 0.01' : `p ${p.toFixed(2)}`;
}

export function MechanicsRow({ metric }) {
  const [lo, mid, hi] = metric.lobby;
  const tip = `You ${fmt(metric.you, metric.unit)} over ${metric.n} duels · lobby median ${fmt(mid, metric.unit)}, middle half ${fmt(lo, metric.unit)} to ${fmt(hi, metric.unit)} over ${metric.lobby_n} · ${BETTER[metric.better]}`;
  return (
    <div className="coach-mech-row" title={tip}>
      <div className="coach-mech-name">
        <strong>{metric.label}</strong>
        <span>
          You <b>{fmt(metric.you, metric.unit)}</b> · lobby {fmt(mid, metric.unit)} · {BETTER[metric.better]}
        </span>
      </div>
      <div className="coach-mech-strip" aria-label={tip}>
        <div className="coach-mech-axis" />
        {hi > lo && (
          <div
            className="coach-mech-iqr"
            style={{ left: `${place(lo, metric.domain)}%`, width: `${place(hi, metric.domain) - place(lo, metric.domain)}%` }}
          />
        )}
        <div className="coach-mech-med" style={{ left: `${place(mid, metric.domain)}%` }} />
        <div className="coach-mech-you" style={{ left: `${place(metric.you, metric.domain)}%` }} />
      </div>
      <div className={`coach-mech-chip is-${metric.evidence.replace(' ', '-')}`}>
        {EVIDENCE[metric.evidence] || metric.evidence}
        <small>{pText(metric.p)}</small>
      </div>
    </div>
  );
}

function share([k, n]) {
  return n ? Math.round((100 * k) / n) : 0;
}

export function RateRow({ rate }) {
  const you = share(rate.you);
  const lobby = share(rate.lobby);
  const tip = `You ${rate.you[0]} of ${rate.you[1]} duels · lobby ${rate.lobby[0]} of ${rate.lobby[1]} · higher is better`;
  return (
    <div className="coach-mech-row" title={tip}>
      <div className="coach-mech-name">
        <strong>{rate.label}</strong>
        <span>
          You <b>{rate.you[0]}/{rate.you[1]} ({you}%)</b> · lobby {lobby}%
        </span>
      </div>
      <div className="coach-mech-strip" aria-label={tip}>
        <div className="coach-mech-axis" />
        <div className="coach-mech-med" style={{ left: `${lobby}%` }} />
        <div className="coach-mech-you" style={{ left: `${you}%` }} />
      </div>
      <div className={`coach-mech-chip is-${rate.evidence.replace(' ', '-')}`}>
        {EVIDENCE[rate.evidence] || rate.evidence}
        <small>{pText(rate.p)}</small>
      </div>
    </div>
  );
}

export default function MechanicsCard({ mechanics }) {
  if (!mechanics?.metrics?.length) return null;
  const [won, total] = mechanics.duels.you;
  const [lobbyWon, lobbyTotal] = mechanics.duels.lobby;
  const youMove = mechanics.movement?.you || {};
  const lobbyMove = mechanics.movement?.lobby || {};
  const pct = (x) => `${Math.round((x || 0) * 100)}%`;
  return (
    <details className="coach-mech">
      <summary>
        Mechanics vs your lobby · duels won {won}/{total} vs {Math.round((100 * lobbyWon) / Math.max(1, lobbyTotal))}%
        <span className={`coach-mech-chip is-${mechanics.duels.evidence.replace(' ', '-')}`}>
          {EVIDENCE[mechanics.duels.evidence]}
          <small>{pText(mechanics.duels.p)}</small>
        </span>
      </summary>
      <div className="coach-mech-legend">
        <span><i className="coach-mech-dot" /> You (median)</span>
        <span><i className="coach-mech-band" /> Other players this game, middle half and median</span>
      </div>
      {mechanics.rates?.length > 0 && <h4 className="coach-mech-head">First shot</h4>}
      {mechanics.rates?.map((rate) => (
        <RateRow key={rate.key} rate={rate} />
      ))}
      {mechanics.rates?.length > 0 && <h4 className="coach-mech-head">Aim and movement</h4>}
      {mechanics.metrics.map((metric) => (
        <MechanicsRow key={metric.key} metric={metric} />
      ))}
      {youMove.run != null && (
        <p className="coach-mech-move">
          Alive time running / walking / still: you {pct(youMove.run)} / {pct(youMove.walk)} / {pct(youMove.still)}, lobby{' '}
          {pct(lobbyMove.run)} / {pct(lobbyMove.walk)} / {pct(lobbyMove.still)}.
        </p>
      )}
      <p className="coach-mech-note">
        One game is a small sample, so most rows are early calls. First sight means the enemy was in line of sight and on your screen.
      </p>
    </details>
  );
}
