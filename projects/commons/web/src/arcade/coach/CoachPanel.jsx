import React from 'react';
import {boardOf, DEFAULT_RANK, factRows, isRank, moveCells, RANKS, RULES} from './coach-rules.js';

const RANK_KEY = 'arcade.coach.rank';

export function savedRank() {
  try {
    const stored = localStorage.getItem(RANK_KEY);
    if (isRank(stored)) return stored;
  } catch {
    // Storage can be unavailable, including within a privacy-restricted frame.
  }
  return DEFAULT_RANK;
}

export function saveRank(rank) {
  try {localStorage.setItem(RANK_KEY, rank);} catch { /* Keep the choice for this session. */ }
}

// Buttons here must not take the keyboard from the game.
const keepFocus = event => event.preventDefault();

export function RankPicker({rank, onRank}) {
  return <>
    <div className="arcade-actions arcade-focus" role="group" aria-label="Coach rank">
      {Object.entries(RANKS).map(([id, {label}]) => <button type="button" key={id} aria-pressed={rank === id}
        onMouseDown={keepFocus} onClick={() => onRank(id)}>{label}</button>)}
    </div>
    <p className="arcade-note">{RANKS[rank].focus}</p>
  </>;
}

export function RulesPicker({rules, onRules}) {
  return <>
    <div className="arcade-actions arcade-focus" role="group" aria-label="Drill rules">
      {Object.entries(RULES).map(([id, {label}]) => <button type="button" key={id} aria-pressed={rules === id}
        onClick={() => onRules(id)}>{label}</button>)}
    </div>
    <p className="arcade-note">{RULES[rules].note}</p>
  </>;
}

/** Draws the lowest rows of a position. Each layer is `{kind, cells, opacity}`. */
export function CoachBoard({position, layers = [], rows = 20, label}) {
  const board = boardOf(position);
  const tall = Math.min(24, Math.max(rows, ...board.heights().map(height => height + 1),
    ...layers.flatMap(({cells}) => cells.map(([, y]) => y + 1))));
  const cell = ([x, y], key) => <rect key={key} x={x + 0.04} y={tall - 1 - y + 0.04} width="0.92" height="0.92" rx="0.12" />;
  const garbage = position.garbage_rows ?? 0;
  const filled = Array.from({length: tall * 10}, (_, i) => [i % 10, Math.floor(i / 10)]).filter(([x, y]) => board.filled(x, y));
  return <svg className="coach-board" viewBox={`0 0 10 ${tall}`} role="img" aria-label={label}>
    <g data-kind="stack">{filled.filter(([, y]) => y >= garbage).map(cell)}</g>
    <g data-kind="garbage">{filled.filter(([, y]) => y < garbage).map(cell)}</g>
    {layers.map(({kind, cells, opacity = 1}) => <g key={kind} data-kind={kind} opacity={opacity}>{cells.map(cell)}</g>)}
  </svg>;
}

function Moment({moment: {number, state, played, report}}) {
  const {score_delta: delta} = report.estimated_advantage;
  const best = report.best_line[0].choice;
  return <li className="coach-moment">
    <h4>Piece {number} <span>{(delta / 100).toFixed(1)} lines behind</span></h4>
    <div className="coach-boards">
      <figure><CoachBoard position={state} rows={8} label={`Your ${played.piece}`} layers={[{kind: 'played', cells: moveCells(played)}]} />
        <figcaption>You: {played.hold && 'hold, '}{played.piece}</figcaption></figure>
      <figure><CoachBoard position={state} rows={8} label={`Best ${best.piece}`} layers={[{kind: 'best', cells: moveCells(best)}]} />
        <figcaption>Best: {best.hold && 'hold, '}{best.piece}</figcaption></figure>
    </div>
    <p>{report.headline.text}</p>
    {factRows(report).length > 0 && <table>
      <thead><tr><th>Right after the move</th><th>You</th><th>Best</th></tr></thead>
      <tbody>{factRows(report).map(({kind, label, played: yours, best: theirs}) =>
        <tr key={kind}><th scope="row">{label}</th><td>{yours}</td><td>{theirs}</td></tr>)}</tbody>
    </table>}
  </li>;
}

export default function CoachPanel({view, rank, unaided, finished, onRank, onUnaided, onWhy, onReview}) {
  const line = view.hint ?? view.guide;
  return <section className="arcade-runs coach-panel" aria-label="Practice coach">
    <h3>Coach</h3>
    <RankPicker rank={rank} onRank={onRank} />
    {view.unavailable ? <p>Hints are unavailable in this browser.</p> : <>
      <p className="coach-line" role="status" data-hint={view.hint ? '' : undefined}>
        {line ?? (unaided ? 'Test mode: no ghosts.' : 'Ghosts fade as you find good placements.')}</p>
      <div className="arcade-actions">
        <button type="button" aria-pressed={unaided} onMouseDown={keepFocus} onClick={() => onUnaided(!unaided)}>Test mode</button>
        <button type="button" disabled={!view.locks} onMouseDown={keepFocus} onClick={onWhy}>Why?</button>
        <button type="button" disabled={!view.locks || view.reviewing} onMouseDown={keepFocus} onClick={onReview}>
          {view.reviewing ? 'Reviewing…' : 'Review'}</button>
      </div>
      {view.why && <div className="coach-why"><h4>Your last piece</h4>{view.why.map(text => <p key={text}>{text}</p>)}</div>}
      {view.review && <div className="coach-review"><h4>{finished ? 'Game review' : 'Review so far'}</h4>
        {view.review.length ? <ol>{view.review.map(moment => <Moment key={moment.number} moment={moment} />)}</ol> :
          <p>No costly moves found.</p>}</div>}
    </>}
  </section>;
}
