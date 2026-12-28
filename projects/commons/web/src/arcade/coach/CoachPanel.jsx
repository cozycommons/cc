import React, {useCallback, useEffect, useState} from 'react';
import {boardOf, DEFAULT_RANK, factRows, isMistake, isRank, moveCells, RANKS, RULES, verdictOf} from './coach-rules.js';
import {firstStop, stepFrom, stepOf, tally} from './review.js';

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
export const keepFocus = event => event.preventDefault();

// Picking the choice that is already on changes nothing, so it must not start anything over.
export function RankPicker({rank, onRank}) {
  return <>
    <div className="arcade-actions arcade-focus" role="group" aria-label="Coach rank">
      {Object.entries(RANKS).map(([id, {label}]) => <button type="button" key={id} aria-pressed={rank === id}
        onMouseDown={keepFocus} onClick={() => rank === id || onRank(id)}>{label}</button>)}
    </div>
    <p className="arcade-note">{RANKS[rank].focus}</p>
  </>;
}

export function RulesPicker({rules, onRules}) {
  return <>
    <div className="arcade-actions arcade-focus" role="group" aria-label="Drill rules">
      {Object.entries(RULES).map(([id, {label}]) => <button type="button" key={id} aria-pressed={rules === id}
        onClick={() => rules === id || onRules(id)}>{label}</button>)}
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

/** Which columns a move fills, for players who cannot see the board. */
function columnsOf(cells) {
  const columns = cells.map(([x]) => x + 1), [left, right] = [Math.min(...columns), Math.max(...columns)];
  return left === right ? `column ${left}` : `columns ${left} to ${right}`;
}

function Moment({moment: {number, state, played, report}, last}) {
  const best = report.best_line[0].choice;
  const facts = report.estimated_advantage.about_equal ? [] : factRows(report);
  return <div className="coach-moment">
    <h4 aria-live="polite">Piece {number} of {last} <span>{verdictOf(report)}</span></h4>
    <div className="coach-boards">
      <figure><CoachBoard position={state} rows={8} label={`Your ${played.piece} in ${columnsOf(moveCells(played))}`} layers={[{kind: 'played', cells: moveCells(played)}]} />
        <figcaption>You: {played.hold && 'hold, '}{played.piece}</figcaption></figure>
      <figure><CoachBoard position={state} rows={8} label={`Best ${best.piece} in ${columnsOf(moveCells(best))}`} layers={[{kind: 'best', cells: moveCells(best)}]} />
        <figcaption>Best: {best.hold && 'hold, '}{best.piece}</figcaption></figure>
    </div>
    <div aria-live="polite">{!report.estimated_advantage.about_equal && <p>{report.headline.text}</p>}</div>
    {facts.length > 0 && <table>
      <thead><tr><th>Right after the move</th><th>You</th><th>Best</th></tr></thead>
      <tbody>{facts.map(({kind, label, played: yours, best: theirs}) =>
        <tr key={kind}><th scope="row">{label}</th><td>{yours}</td><td>{theirs}</td></tr>)}</tbody>
    </table>}
  </div>;
}

/** Steps through the judged moves of one game. The arrow and bracket keys work once it is `finished`. */
function Review({moves, finished}) {
  // The place belongs to one list of moves, so another game or rank never opens at the old one.
  const [place, setPlace] = useState({moves, at: firstStop(moves)});
  const at = place.moves === moves ? place.at : firstStop(moves);
  const go = useCallback(step => setPlace(now =>
    ({moves, at: stepFrom(moves, now.moves === moves ? now.at : firstStop(moves), step)})), [moves]);
  useEffect(() => {
    if (!finished) return;
    const press = event => {
      const step = stepOf(event);
      if (!step) return;
      event.preventDefault();
      go(step);
    };
    addEventListener('keydown', press);
    return () => removeEventListener('keydown', press);
  }, [go, finished]);
  const mistakes = moves.some(({report}) => isMistake(report));
  // A button that turns off under the keyboard would lose the focus, so it only says that it is off.
  const button = (label, key, step) => <button type="button" aria-disabled={stepFrom(moves, at, step) === at}
    aria-keyshortcuts={finished ? key : undefined} onMouseDown={keepFocus} onClick={() => go(step)}>{label}</button>;
  return <>
    {moves.length > 1 && <>
      <div className="arcade-actions coach-steps" role="group" aria-label="Step through the game">
        {mistakes && <>
          {button('Prev mistake', '[', {by: -1, mistakes: true})}
          {button('Next mistake', ']', {by: 1, mistakes: true})}
        </>}
        {button('Prev piece', 'ArrowLeft', {by: -1})}
        {button('Next piece', 'ArrowRight', {by: 1})}
      </div>
      {finished && <p className="arcade-note coach-shortcuts">{mistakes && <><kbd>[</kbd> <kbd>]</kbd> mistakes, </>}<kbd>←</kbd> <kbd>→</kbd> pieces</p>}
    </>}
    <Moment moment={moves[at]} last={moves.at(-1).number} />
  </>;
}

/** The one line at the top: a hint, where the ghost goes, or why there is neither. */
function lineOf({hint, guide, unavailable, locks}, unaided) {
  if (unavailable) return locks ? 'The coach stopped. Review tries again.' : 'Hints are unavailable in this browser.';
  return hint ?? guide ?? (unaided ? 'Test mode: no ghosts.' : 'Good placements fade the ghosts.');
}

export default function CoachPanel({view, rank, unaided, finished, onRank, onUnaided, onWhy, onReview}) {
  const {hint, unavailable, locks, why, review, reviewing} = view;
  return <section className="arcade-runs coach-panel" aria-label="Practice coach">
    <h3>Coach</h3>
    <RankPicker rank={rank} onRank={onRank} />
    <p className="coach-line" role="status" data-hint={hint && !unavailable ? '' : undefined} data-stopped={unavailable ? '' : undefined}>
      {lineOf(view, unaided)}</p>
    {/* A coach that stops keeps what it said about this game, and the buttons that start it again. */}
    {(!unavailable || locks > 0) && <>
      <div className="arcade-actions">
        <button type="button" aria-pressed={unaided} onMouseDown={keepFocus} onClick={() => onUnaided(!unaided)}>Test mode</button>
        <button type="button" disabled={!locks} onMouseDown={keepFocus} onClick={onWhy}>Why?</button>
        <button type="button" disabled={!locks} aria-disabled={reviewing || undefined} onMouseDown={keepFocus}
          onClick={() => reviewing || onReview()}>{reviewing ? 'Reviewing…' : 'Review'}</button>
      </div>
      {/* Both live regions stay on the page, because text that arrives together with its region is not read out. */}
      <div className="coach-why" aria-live="polite">{why && <><h4>Your last piece</h4>{why.map(text => <p key={text}>{text}</p>)}</>}</div>
      <div className="coach-review">
        <div aria-live="polite">{review && <><h4>{finished ? 'Game review' : 'Review so far'}</h4>
          <p>{review.length ? tally(review) || 'No mistakes found.' : 'No pieces to review.'}</p></>}</div>
        {review?.length > 0 && <Review moves={review} finished={finished} />}
      </div>
    </>}
  </section>;
}
