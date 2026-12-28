import React, {useEffect, useRef, useState} from 'react';
import {createGhostFade, friendsStatus, isLeague, leagueStatus, lockFacts, moveCells} from './coach-rules.js';
import {CoachBoard, keepFocus, RankPicker, RulesPicker} from './CoachPanel.jsx';
import {DRILLS, rulesOf, startPosition} from './drills.js';
import {startCoach} from './wasm-coach.js';

const KEYS = {ArrowLeft: 'left', ArrowRight: 'right', ArrowDown: 'soft_drop', ArrowUp: 'rotate_cw', KeyX: 'rotate_cw',
  KeyZ: 'rotate_ccw', KeyA: 'rotate180', KeyC: 'hold', ShiftLeft: 'hold', ShiftRight: 'hold', Space: 'hard_drop'};
const BUTTONS = {left: ['←', 'Left'], right: ['→', 'Right'], rotate_ccw: ['⟲', 'Rotate left'], rotate_cw: ['⟳', 'Rotate right'],
  rotate180: ['180°', 'Rotate 180°'], soft_drop: ['↓', 'Down'], hold: ['Hold'], hard_drop: ['Drop']};
// The engine takes 2,048 inputs for one piece, and the last one has to be the drop.
const MOST_INPUTS = 2047;

/** The main reason, and what the drill is about if that is a different one. */
function reasonsFor({headline, bullets}, topic) {
  const lesson = headline.topic !== topic && bullets.find(reason => reason.topic === topic);
  return [headline, ...(lesson ? [lesson] : [])].map(({text}) => text);
}

/** Hold and the queue as they are now. A piece that came in with a hold has already changed them. */
function shownQueue({active, hold, queue}, pose) {
  if (!pose?.held) return {hold, queue};
  return {hold: active, queue: hold ? queue : queue.slice(1)};
}

/**
 * Drills for one rank, played on a small board. The engine moves the pieces, so both rulesets work
 * the same here. `connect` starts the coach's worker.
 */
export default function TetrisDrills({rank, onRank, connect = startCoach}) {
  const [rules, setRules] = useState('friends');
  const [drill, setDrill] = useState(null);
  const [test, setTest] = useState(false);
  const [game, setGame] = useState(null);
  const client = useRef(null);
  // The piece being placed: its position, every input so far and whether it is being judged. It is
  // replaced with the piece or the game, so an answer about another one is not wanted any more.
  const turn = useRef(null);
  const well = useRef(null);
  useEffect(() => () => {turn.current = null; client.current?.close(); client.current = null;}, []);

  function leave() {
    turn.current = null;
    setDrill(null); setGame(null);
  }
  function giveUp() {
    turn.current = null;
    // A worker that crashed never answers again, so the next drill starts a new one.
    client.current?.close();
    client.current = null;
    setGame({failed: true});
  }
  function failed(asked, error) {
    if (asked === turn.current && error.code === 'Unavailable') giveUp();
  }
  /** Shows where the inputs so far have taken the piece. */
  async function look(asked) {
    const {length} = asked.inputs;
    try {
      const pose = await client.current.play({state: asked.position, inputs: [...asked.inputs]});
      if (asked !== turn.current) return;
      // An input that did nothing is not worth repeating.
      if (pose.blocked && asked.inputs.length === length) asked.inputs.pop();
      if (pose.top_out) turn.current = null;
      setGame(now => ({...now, pose, over: Boolean(pose.top_out), lost: Boolean(pose.top_out)}));
    } catch (error) {failed(asked, error);}
  }
  function take(position) {
    turn.current = position.active ? {position, inputs: [], judging: false} : null;
    if (turn.current) look(turn.current);
  }
  function begin(next, unaided = test) {
    turn.current = null;
    try {
      if (client.current?.closed) {client.current.close(); client.current = null;}
      client.current ??= connect();
    } catch {
      setGame({failed: true});
      return;
    }
    const position = startPosition(next);
    setDrill(next); setTest(unaided);
    setGame({position, pose: null, over: false, lost: false, fade: createGhostFade(), tries: 0, good: 0, report: null, outcome: null, best: null});
    take(position);
  }
  const position = game?.position;
  // Each start has its own fade. The board only exists once the first one is on the page.
  const started = game?.fade;
  useEffect(() => {if (started) well.current?.focus();}, [started]);
  // The last drop takes its button off the page, and the focus with it.
  const over = game?.over;
  useEffect(() => {if (over && document.activeElement === document.body) well.current?.focus();}, [over]);
  useEffect(() => {
    if (!position?.active) return;
    let current = true;
    // A crash can drop the client after this position is drawn and before this runs.
    client.current?.search({state: position, top: 1}, 'ghost').then(({moves: [best]}) => {
      if (current && best) setGame(now => now?.position === position ? {...now, best: best.placement.choice} : now);
    }, error => {if (current && error.code === 'Unavailable') giveUp();});
    return () => {current = false;};
  }, [position]);

  async function drop(asked) {
    asked.judging = true;
    try {
      const {lock, top_out: lost} = await client.current.play({state: asked.position, inputs: [...asked.inputs, 'hard_drop']});
      if (asked !== turn.current) return;
      const {played, outcome, position: next} = lock;
      const report = await client.current.explainMove({state: asked.position, played, spins: [played.spin], rank});
      if (asked !== turn.current) return;
      const good = report.estimated_advantage.about_equal;
      // Outside a test the piece comes back until it is placed well.
      const moved = good || test ? {position: next, best: null, over: !next.active, lost: Boolean(lost)} : {};
      game.fade.record(report);
      setGame(now => ({...now, report, outcome, tries: now.tries + 1, good: now.good + good, pose: null, ...moved}));
      take(good || test ? next : asked.position);
    } catch (error) {
      failed(asked, error);
      asked.judging = false;
      if (asked === turn.current) look(asked);
    }
  }
  const league = rules === 'league';
  const offered = action => action !== 'rotate180' || league;
  function act(action) {
    const asked = turn.current;
    if (!asked || asked.judging) return;
    if (action === 'hard_drop') drop(asked);
    else if (asked.inputs.length < MOST_INPUTS) {
      asked.inputs.push(action);
      look(asked);
    }
  }
  const pose = game?.pose;
  const opacity = game?.fade?.opacity(test) ?? 0;
  // Hold works once per piece, so after it a ghost for the piece that went away is out of reach.
  const ghost = opacity > 0 && game.best && (game.best.hold || !pose?.held) ? game.best : null;
  const shown = position && shownQueue(position, pose);
  const layers = !pose?.active ? [] : [
    ...(ghost ? [{kind: 'ghost', cells: moveCells(ghost), opacity}] : []),
    {kind: 'shadow', cells: pose.landing},
    {kind: 'piece', cells: pose.cells},
  ];
  const facts = position && isLeague(position) ? [pose ? leagueStatus(position, pose, rank) : [],
    game.outcome ? lockFacts(game.outcome, rank) : []] : [[], []];
  return <section className="arcade-runs coach-panel coach-drills" aria-label="Drills">
    <h3>Drills</h3>
    <RulesPicker rules={rules} onRules={next => {leave(); setRules(next);}} />
    <RankPicker rank={rank} onRank={next => {leave(); onRank(next);}} />
    <div className="arcade-actions arcade-focus" role="group" aria-label="Drill">
      {DRILLS.filter(each => each.rank === rank && rulesOf(each) === rules).map(each => <button type="button" key={each.id}
        aria-pressed={drill?.id === each.id} onClick={() => begin(each)}>{each.title}</button>)}
    </div>
    {game?.failed && <div role="alert"><p>Drills are unavailable in this browser.</p><p className="arcade-note">Choose a drill to try again.</p></div>}
    {position && <>
      <p>{drill.goal}</p>
      <div className="arcade-actions"><button type="button" aria-pressed={test} onClick={() => begin(drill, !test)}>Test mode (no ghosts)</button></div>
      <div className="coach-well" ref={well} tabIndex={0} role="application" aria-label={`${drill.title} board`}
        onKeyDown={event => {
          const action = KEYS[event.code];
          if (!action || !offered(action) || event.metaKey || event.ctrlKey || event.altKey) return;
          event.preventDefault();
          if (!event.repeat || ['left', 'right', 'soft_drop'].includes(action)) act(action);
        }}>
        <CoachBoard position={position} layers={layers} rows={22} label={`${drill.title} well`} />
      </div>
      <p className="arcade-note">Hold {shown.hold ?? '–'} · Next {shown.queue.join(' ') || '–'}
        {!league && friendsStatus(position, rank).map(text => ` · ${text}`)}
        {ghost?.hold && !pose?.held && ' · Hold first for the ghost'}</p>
      {facts[0].length > 0 && <p className="arcade-note">{facts[0].join(' · ')}</p>}
      {!game.over ? <div className="arcade-actions coach-keys">{Object.entries(BUTTONS).filter(([action]) => offered(action)).map(([action, [label, name]]) =>
        <button type="button" key={action} aria-label={name} onMouseDown={keepFocus} onClick={() => act(action)}>{label}</button>)}</div> :
        <button type="button" onClick={() => begin(drill)}>Again</button>}
      <div role="status">{(game.report ? reasonsFor(game.report, drill.topic) :
        [`Use the arrow keys, Z, X, C and Space while the board is selected.${league ? ' A turns the piece 180°.' : ''}`])
        .map(text => <p key={text}>{text}</p>)}</div>
      {facts[1].length > 0 && <p className="arcade-note">Your last lock: {facts[1].join(' · ')}</p>}
      <div aria-live="polite">
        {game.over && <p>{game.lost ? 'You topped out.' : 'Drill finished.'}</p>}
        {game.tries > 0 && <p className="arcade-note">{game.good} of {game.tries} placements were as good as the best.</p>}
      </div>
    </>}
  </section>;
}
