import React from 'react';

export const TITLES = {sprint: 'Sprint', marathon: 'Marathon', battle: 'Battle'};
// A Battle record's match type; records from before the game sent it have none.
const MATCH_TYPES = {timed: 'Timed', 'last-one-standing': 'Last one standing'};
const SHOWN = 8;

export function clock(ms) {
  const minutes = Math.floor(ms / 60000);
  const seconds = ((ms % 60000) / 1000).toFixed(2).padStart(5, '0');
  return `${minutes}:${seconds}`;
}

function cleared(run) {
  return run.metrics.lines >= 40 && run.metrics.elapsed_ms > 0;
}

export function result(run) {
  const m = run.metrics;
  if (run.game === 'sprint') return cleared(run)
    ? {value: clock(m.elapsed_ms), detail: '40 lines'}
    : {value: `${m.lines ?? 0}/40`, detail: 'Topped out'};
  if (run.game === 'marathon') return {value: `${(m.score ?? 0).toLocaleString()} pts`,
    detail: `Level ${m.level ?? 1} · ${m.lines ?? 0} lines`};
  if (run.game === 'battle') return {value: m.won ? 'Won' : m.tied ? 'Tied' : 'Lost',
    detail: [m.opponent && `vs ${m.opponent}`, MATCH_TYPES[m.match_type], m.kos != null && `${m.kos} KO${m.kos === 1 ? '' : 's'}`, m.rank != null && `Rank ${m.rank}`].filter(Boolean).join(' · ')};
  return {value: 'Finished', detail: ''};
}

function bests(runs) {
  const tiles = [];
  const sprint = runs.filter(run => run.game === 'sprint' && cleared(run));
  if (sprint.length) {
    const best = sprint.reduce((a, b) => b.metrics.elapsed_ms < a.metrics.elapsed_ms ? b : a);
    tiles.push({mode: 'sprint', id: best.id, value: clock(best.metrics.elapsed_ms), label: 'Best time'});
  }
  const marathon = runs.filter(run => run.game === 'marathon');
  if (marathon.length) {
    const best = marathon.reduce((a, b) => (b.metrics.score ?? 0) > (a.metrics.score ?? 0) ? b : a);
    tiles.push({mode: 'marathon', id: best.id, value: (best.metrics.score ?? 0).toLocaleString(), label: 'Best score'});
  }
  const battle = runs.filter(run => run.game === 'battle');
  if (battle.length) {
    const wins = battle.filter(run => run.metrics.won).length;
    const rank = battle.find(run => run.metrics.rank != null)?.metrics.rank;
    tiles.push({mode: 'battle', value: `${wins}–${battle.length - wins}`, label: rank != null ? `Wins · rank ${rank}` : 'Wins–losses'});
  }
  return tiles;
}

export function ago(seconds, now) {
  const elapsed = Math.max(0, now / 1000 - seconds);
  if (elapsed < 60) return 'Just now';
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)} min ago`;
  if (elapsed < 86400) return `${Math.floor(elapsed / 3600)} h ago`;
  return new Date(seconds * 1000).toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
}

export default function RunHistory({runs, game, titled = true, now = Date.now()}) {
  const finished = runs.filter(run => run.complete).map(run => ({...run, game: run.game || game}));
  const tiles = bests(finished);
  const records = new Set(tiles.map(tile => tile.id).filter(Boolean));
  return <section className="arcade-runs" aria-label={titled ? undefined : 'Your runs'} aria-labelledby={titled ? 'arcade-runs-title' : undefined}>
    {titled && <h2 id="arcade-runs-title">Your runs</h2>}
    {tiles.length > 0 && <ul className="run-bests" aria-label="Personal bests">
      {tiles.map(tile => <li key={tile.mode} data-mode={tile.mode}>
        <span className="run-mode">{TITLES[tile.mode]}</span>
        <strong>{tile.value}</strong>
        <span className="run-label">{tile.label}</span>
      </li>)}
    </ul>}
    {finished.length ? <ol className="run-list">{finished.slice(0, SHOWN).map(run => {
      const {value, detail} = result(run);
      return <li key={run.id} data-mode={run.game}>
        <span className="run-mode">{TITLES[run.game] ?? run.game}</span>
        <strong>{value}</strong>
        <span className="run-detail">{detail}</span>
        {records.has(run.id) && <span className="run-record">Best</span>}
        <time dateTime={new Date(run.started_at * 1000).toISOString()}>{ago(run.started_at, now)}</time>
      </li>;
    })}</ol> : <p>No finished runs yet. Your results will show up here.</p>}
  </section>;
}
