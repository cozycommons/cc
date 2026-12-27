import React, {useEffect, useRef, useState} from 'react';
import {advance, boardOf, createGhostFade, heldPiece, moveCells, SPUN, toMove} from './coach-rules.js';
import {CoachBoard, RankPicker} from './CoachPanel.jsx';
import {DRILLS, startPosition} from './drills.js';
import {rotate, shift, slide} from './search.js';
import {cellsOf, spawnState} from './srs.js';
import {startCoach} from './wasm-coach.js';

const KEYS = {ArrowLeft: 'left', ArrowRight: 'right', ArrowDown: 'down', ArrowUp: 'cw', KeyX: 'cw', KeyZ: 'ccw',
  KeyC: 'hold', ShiftLeft: 'hold', ShiftRight: 'hold', Space: 'drop'};
const BUTTONS = {left: '←', right: '→', ccw: '⟲', cw: '⟳', down: '↓', hold: 'Hold', drop: 'Drop'};

const spawned = (piece, hold = false) => ({piece, hold, state: spawnState(piece), spun: false});

function steer(position, piece, action) {
  const board = boardOf(position);
  if (action === 'hold') {
    const next = piece.hold ? null : heldPiece(position);
    return next ? spawned(next, true) : piece;
  }
  const turned = {cw: 1, ccw: -1}[action];
  const [dx, dy] = {left: [-1, 0], right: [1, 0], down: [0, -1]}[action] ?? [];
  const state = turned ? rotate(board, piece.piece, piece.state, turned)?.state : shift(board, piece.piece, piece.state, dx, dy);
  return state ? {...piece, state, spun: Boolean(turned)} : piece;
}

/** Drills for one rank, played on a small board. `connect` starts the coach's worker. */
export default function TetrisDrills({rank, onRank, connect = startCoach}) {
  const [drill, setDrill] = useState(null);
  const [test, setTest] = useState(false);
  const [game, setGame] = useState(null);
  const client = useRef(null);
  const busy = useRef(false);
  // Goes up whenever the game on screen is replaced, so a late judgment can tell it is not wanted.
  const session = useRef(0);
  const well = useRef(null);
  useEffect(() => () => {session.current += 1; client.current?.close(); client.current = null;}, []);

  function renew() {
    session.current += 1;
    busy.current = false;
  }
  function chooseRank(next) {
    renew();
    onRank(next); setDrill(null); setGame(null);
  }
  function begin(next, unaided = test) {
    renew();
    try {
      client.current ??= connect();
    } catch {
      setGame({failed: true});
      return;
    }
    const position = startPosition(next);
    setDrill(next); setTest(unaided);
    setGame({position, piece: spawned(position.active), fade: createGhostFade(), tries: 0, good: 0, report: null, best: null});
    well.current?.focus();
  }
  const position = game?.position;
  useEffect(() => {
    if (!position?.active) return;
    let current = true;
    client.current.search({state: position, top: 1}, 'ghost').then(({moves: [best]}) => {
      if (current && best) setGame(now => now?.position === position ? {...now, best: best.placement.choice} : now);
    }, error => {if (current && error.code === 'Unavailable') setGame({failed: true});});
    return () => {current = false;};
  }, [position]);

  async function drop() {
    const {piece, fade} = game;
    const asked = session.current;
    const board = boardOf(position);
    const state = slide(board, piece.piece, piece.state, 0, -1);
    const spins = piece.piece === 'T' && piece.spun && state.y === piece.state.y ? SPUN : ['none'];
    busy.current = true;
    try {
      const report = await client.current.explainMove({state: position, played: toMove(piece.piece, state, piece.hold), spins, rank});
      if (asked !== session.current) return;
      const good = report.estimated_advantage.about_equal;
      fade.record(report);
      setGame(now => {
        if (now?.position !== position) return now;
        const scored = {...now, report, tries: now.tries + 1, good: now.good + good};
        // Outside a test the piece comes back until it is placed well.
        if (!good && !test) return {...scored, piece: spawned(position.active)};
        const {choice, outcome} = report.played_line[0];
        const next = advance(position, choice, outcome);
        const lost = report.proven_facts.some(({kind, played}) => kind === 'topped_out' && played);
        if (lost) next.active = null;
        return {...scored, position: next, best: null, piece: next.active && spawned(next.active)};
      });
    } catch (error) {
      if (asked === session.current && error.code === 'Unavailable') setGame({failed: true});
    } finally {
      if (asked === session.current) busy.current = false;
    }
  }
  function act(action) {
    if (busy.current || !game?.piece) return;
    if (action === 'drop') drop();
    else setGame(now => ({...now, piece: steer(now.position, now.piece, action)}));
  }
  const piece = game?.piece;
  const opacity = game?.fade?.opacity(test) ?? 0;
  const layers = !piece ? [] : [
    ...(opacity && game.best ? [{kind: 'ghost', cells: moveCells(game.best), opacity}] : []),
    {kind: 'shadow', cells: cellsOf(piece.piece, slide(boardOf(position), piece.piece, piece.state, 0, -1))},
    {kind: 'piece', cells: cellsOf(piece.piece, piece.state)},
  ];
  return <section className="arcade-runs coach-panel coach-drills" aria-label="Drills">
    <h3>Drills</h3>
    <RankPicker rank={rank} onRank={chooseRank} />
    <div className="arcade-actions arcade-focus" role="group" aria-label="Drill">
      {DRILLS.filter(each => each.rank === rank).map(each => <button type="button" key={each.id}
        aria-pressed={drill?.id === each.id} onClick={() => begin(each)}>{each.title}</button>)}
    </div>
    {game?.failed && <p>Drills are unavailable in this browser.</p>}
    {position && <>
      <p>{drill.goal}</p>
      <div className="arcade-actions"><button type="button" aria-pressed={test} onClick={() => begin(drill, !test)}>Test mode (no ghosts)</button></div>
      <div className="coach-well" ref={well} tabIndex={0} role="application" aria-label={`${drill.title} board`}
        onKeyDown={event => {
          const action = KEYS[event.code];
          if (!action || event.metaKey || event.ctrlKey || event.altKey) return;
          event.preventDefault();
          if (!event.repeat || ['left', 'right', 'down'].includes(action)) act(action);
        }}>
        <CoachBoard position={position} layers={layers} rows={22} label={`${drill.title} well`} />
      </div>
      <p className="arcade-note">Hold {position.hold ?? '–'} · Next {position.queue.join(' ') || '–'}
        {position.garbage[0] && ` · ${position.garbage[0].lines} garbage rows queued`}
        {opacity > 0 && game.best?.hold && !piece.hold && ' · Hold first for the ghost'}</p>
      {piece ? <div className="arcade-actions">{Object.entries(BUTTONS).map(([action, label]) =>
        <button type="button" key={action} aria-label={{left: 'Left', right: 'Right', ccw: 'Rotate left', cw: 'Rotate right', down: 'Down'}[action]}
          onClick={() => act(action)}>{label}</button>)}</div> :
        <button type="button" onClick={() => begin(drill)}>Again</button>}
      <p role="status">{game.report ? game.report.headline.text : 'Click the board, then use the arrow keys, Z, X, C and Space.'}</p>
      {game.tries > 0 && <p className="arcade-note">{game.good} of {game.tries} placements were as good as the best.</p>}
    </>}
  </section>;
}
