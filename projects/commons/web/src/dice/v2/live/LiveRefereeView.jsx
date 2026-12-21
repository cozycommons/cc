import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { LiveBoard } from '../components/Board.jsx';
import {
  BottomSheet,
  ErrorBanner,
  LoadingSkeleton,
  PlayerAvatar,
  Stepper,
  Switch,
} from '../components/Primitives.jsx';
import { describePlay, isThrow, joinNames, shortNames } from '../format.js';
import PlayerStatsTable from './PlayerStatsTable.jsx';
import RoofConfirmation from './RoofConfirmation.jsx';
import FifaTable from './FifaTable.jsx';
import ScoringPad from './ScoringPad.jsx';

import cozyLogo from './cozy.svg';
import diceLogo from './dice.svg';
import './referee.css';

const TOAST_MS = 6000;

function readRoster(match) {
  const [leftTeam, rightTeam] = match?.team_order || ['blue', 'clay'];
  const leftPlayers = match?.teams?.[leftTeam] || [];
  const rightPlayers = match?.teams?.[rightTeam] || [];
  return { leftTeam, rightTeam, leftPlayers, rightPlayers, all: [...leftPlayers, ...rightPlayers] };
}

function Celebration() {
  return (
    <div className="dv-confetti" aria-hidden="true">
      {Array.from({ length: 48 }, (_, index) => (
        <i key={index} style={{
          left: `${(index * 37) % 100}%`,
          animationDelay: `${(index * 73) % 530}ms`,
          animationDuration: `${940 + (index * 139) % 740}ms`,
        }} />
      ))}
    </div>
  );
}

function LiveHeader({ title, subtitle, onMenu }) {
  const navigate = useNavigate();
  return (
    <header className="dv-ref-header">
      <button type="button" aria-label="Back to Play" onClick={() => navigate('/dice')}>
        <img src={cozyLogo} width="30" alt="" />
      </button>
      <button type="button" className="dv-brand" aria-label={onMenu ? 'Game options' : 'Dice home'} onClick={onMenu || (() => navigate('/dice'))}>
        <img src={diceLogo} width="28" alt="" /> DICE {onMenu && <span>⌄</span>}
      </button>
      <h1>{title}</h1>
      <span className="dv-sr">{subtitle}</span>
    </header>
  );
}

function resultLabel(play) {
  if (play.outcome === 'caught') return play.catcher_id ? 'caught' : 'Dead';
  if (play.outcome === 'invalid') return play.characteristics?.length === 2 ? 'Short & low' : play.characteristics?.[0] === 'low' ? 'Low' : 'Short';
  return { point: 'Point', miss: 'Miss', sink: 'Sink', self_sink: 'Self-sink', fifa: 'Miss' }[play.outcome];
}

function PlayLog({ plays, names, scoreByEventId, retossedIds, roster, onEdit, onRetoss, onFifa, expanded, busy }) {
  const log = useRef(null);
  const [rows, setRows] = useState(2);
  useEffect(() => {
    if (expanded || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      setRows(Math.max(1, Math.floor(entry.contentRect.height / 52)));
    });
    observer.observe(log.current);
    return () => observer.disconnect();
  }, [expanded]);
  const avatar = (id) => <PlayerAvatar id={id} name={names.full[id]} url={names.avatars[id]} size={25} />;
  return (
    <ol ref={log} className="dv-list dv-plays" data-expanded={expanded}>
      {plays.slice(expanded ? 0 : -rows).reverse().map((play, position) => {
        const index = plays.length - 1 - position;
        const score = scoreByEventId[play.id];
        let prev = index - 1;
        while (prev >= 0 && !scoreByEventId[plays[prev].id]) prev -= 1;
        const previous = scoreByEventId[plays[prev]?.id] || [0, 0];
        const gain = score && Math.max(score[0] - previous[0], score[1] - previous[1]);
        const scoringTeam = score?.[0] > previous[0] ? roster.leftTeam : roster.rightTeam;
        const text = describePlay(play, names.short);
        const voided = retossedIds.has(play.id);
        const editable = onEdit && isThrow(play) && !voided;
        const fifa = onFifa && editable && ['miss', 'fifa'].includes(play.outcome);
        const retoss = onRetoss && editable && position === 0;
        return (
          <li key={play.id} className="dv-playline">
            <button className="dv-record" aria-label={text} data-void={voided} disabled={busy || !editable} onClick={() => onEdit(play)}>
              {isThrow(play) ? (
                <>
                  <span className="dv-identity">{avatar(play.thrower_id)}<span className="dv-truncate">{names.short[play.thrower_id]}</span></span>
                  {!voided && gain > 0 && <b data-team={scoringTeam}>+{gain}</b>}
                  <span className="dv-verdict">
                    {play.catcher_id && <>{avatar(play.catcher_id)}{names.short[play.catcher_id]} </>}
                    {resultLabel(play)}
                  </span>
                  {editable && <span className="dv-pen" aria-hidden="true">›</span>}
                  {play.fifa && <small>{text}</small>}
                  {play.outcome === 'self_sink' && gain > 0 && <small>Opponents +{gain}</small>}
                </>
              ) : text}
            </button>
            {fifa && <button className="dv-log-action" disabled={busy} onClick={() => onFifa(play)}>{play.fifa ? 'FIFA ›' : '+ FIFA'}</button>}
            {retoss && <button className="dv-log-action" disabled={busy} onClick={() => onRetoss(play)}>Retoss</button>}
          </li>
        );
      })}
      {!plays.length && <li className="dv-slot">First throw</li>}
      {!expanded && rows > 1 && plays.length === 1 && <li className="dv-slot">—</li>}
    </ol>
  );
}

export default function LiveRefereeView({ controller }) {
  const {
    isDemo, loading, busy, error, match, uiHints, leftChance, testOdds, canScore, isJoined, lastToast, clearToast, actions,
  } = controller;

  const [motion, setMotion] = useState(() => {
    try {
      return localStorage.getItem('dice.motion') !== 'off';
    } catch {
      return true;
    }
  });
  const changeMotion = (enabled) => {
    setMotion(enabled);
    try {
      localStorage.setItem('dice.motion', enabled ? 'on' : 'off');
    } catch {
      return;
    }
  };
  const [throwerId, setThrowerId] = useState('');
  const [redo, setRedo] = useState(null);
  const [view, setView] = useState('play');
  const [sheet, setSheet] = useState(null);
  const [scoreDraft, setScoreDraft] = useState([0, 0]);
  const [editingPlay, setEditingPlay] = useState(null);
  const [editThrowerId, setEditThrowerId] = useState('');
  const [extension, setExtension] = useState(null);

  const roster = useMemo(() => readRoster(match), [match]);
  const fullNames = useMemo(() => match?.player_names || {}, [match]);
  const names = useMemo(() => shortNames(fullNames), [fullNames]);
  const suggestedId = uiHints?.suggested_thrower_id;
  const firstPlayerId = roster.all[0];
  const plays = uiHints?.active_events || match?.events || [];
  const latestPlayId = plays.at(-1)?.id;
  const isReady = match?.status === 'ready_to_finish';

  useEffect(() => {
    const nextId = suggestedId || firstPlayerId;
    if (nextId) setThrowerId(nextId);
  }, [suggestedId, firstPlayerId, latestPlayId]);

  useEffect(() => {
    setExtension(null);
  }, [match?.version]);

  useEffect(() => {
    if (!lastToast) return undefined;
    const timer = window.setTimeout(clearToast, TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [lastToast]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!match) {
    return (
      <>
        <LiveHeader title="Live game" />
        <main className="dv-live-main">
          {loading && !error
            ? <LoadingSkeleton rows={5} />
            : <ErrorBanner title="Couldn’t load this game" error={error || 'It may have been deleted.'} onRetry={actions.reload} />}
        </main>
      </>
    );
  }

  const avatars = match.player_avatars || {};
  const score = [match.score?.[0] ?? 0, match.score?.[1] ?? 0];
  const target = match.projection?.extended_target || match.rules_snapshot?.target_score || 5;
  const isCompleted = match.status === 'completed';
  const pendingRetoss = uiHints?.pending_retoss || null;
  const retossedIds = new Set(uiHints?.retossed_event_ids || []);
  const playerStats = match.projection?.player_stats || match.projection?.recorded_stats?.players || {};
  const winBy = match.rules_snapshot?.win_by || 1;
  const chance = isCompleted ? (score[0] === score[1] ? 0.5 : Number(score[0] > score[1])) : leftChance;
  const testChance = isCompleted ? null : testOdds;
  const teamNames = (ids) => joinNames(ids.map((id) => names[id] || 'Player'));
  const leftNames = teamNames(roster.leftPlayers);
  const rightNames = teamNames(roster.rightPlayers);
  const leaders = score[0] > score[1] ? leftNames : rightNames;
  const leadingScore = `${Math.max(...score)}–${Math.min(...score)}`;
  const canManage = isDemo || isJoined;
  const trailers = score[0] > score[1] ? rightNames : leftNames;
  const high = Math.max(...score);
  const toggleView = (tab) => setView(view === tab ? 'play' : tab);
  const recordPlay = (play) => actions.recordThrow({
    throwerId,
    ...(pendingRetoss?.event_id ? { replayOf: pendingRetoss.event_id } : {}),
    ...play,
  });

  const canRedo = canScore && redo?.matchId === match.id && redo.version === match.version
    && (!isDemo || redo.previous === plays.at(-1));
  const runRedo = () => {
    const play = redo.play;
    setRedo(null);
    actions.recordThrow({
      throwerId: play.thrower_id,
      outcome: play.outcome,
      catcherId: play.catcher_id,
      fifa: play.fifa,
      characteristics: play.characteristics,
      replayOf: play.replay_of,
    });
  };
  const runUndo = async () => {
    setRedo(null);
    const play = plays.at(-1);
    const ordinary = play?.kind === 'observation' && !play.replacement_for && (!lastToast?.onUndo || lastToast.id === play.id);
    const receipt = lastToast?.onUndo ? await lastToast.onUndo() : await actions.undo();
    if (lastToast?.onUndo) clearToast();
    if (ordinary && (isDemo || receipt?.accepted_version)) {
      setRedo({ matchId: match.id, play, previous: plays.at(-2), version: isDemo ? match.version - 1 : receipt.accepted_version });
    }
  };

  const openEdit = (play, start = 'edit') => {
    setEditingPlay(play);
    setEditThrowerId(play.thrower_id);
    setSheet(start);
  };
  const openRoof = () => {
    setEditThrowerId(throwerId);
    setSheet('offroof');
  };
  const closeSheet = () => setSheet(null);
  const thenClose = (action) => async () => {
    closeSheet();
    await action();
  };

  const canUndo = Boolean(lastToast?.onUndo) || (canScore && plays.length > 0);
  const latestPlay = plays.at(-1);
  let lastPlayText = 'Tap who threw, then what happened';
  if (lastToast?.onUndo) lastPlayText = lastToast.summary;
  else if (latestPlay) lastPlayText = describePlay(latestPlay, names);
  else if (!canScore) lastPlayText = 'No throws yet';

  const throwerName = names[throwerId] || 'Player';
  let padHeading = `${throwerName} threw`;
  if (pendingRetoss) padHeading = `${throwerName} retosses`;
  else if (uiHints?.dice_back && throwerId === suggestedId) padHeading = `Dice back! ${throwerName} threw`;

  return (
    <div className="dv-ref" data-motion={motion} data-busy={busy} onClickCapture={(event) => {
      const button = event.target.closest('button');
      if (!motion || !button || button.disabled) return;
      const dead = button.classList.contains('dv-dead');
      button.animate?.(dead
        ? [0, -4, 4, -3, 2, -1, 0].map(x => ({ transform: `translateX(${x}px)` }))
        : [{ scale: '.94', filter: 'brightness(.93)' }, { scale: '1.02' }, { scale: '1', filter: 'brightness(1)' }],
      { duration: dead ? 245 : 205, easing: 'ease-out' });
    }}>
      <LiveHeader
        title={isCompleted ? 'Final score' : `First to ${target} · Win by ${winBy}`}
        subtitle={isDemo ? 'Nothing here is saved' : `First to ${target}, win by ${winBy}, ${match.ranked ? 'ranked' : 'unranked'}`}
        onMenu={canManage ? () => setSheet('menu') : null}
      />

      <main className="dv-live-main">
        <div className="dv-live-table">
          <div className="dv-game-panel">
            <LiveBoard roster={roster} score={score} chance={chance} testChance={testChance} names={names} avatars={avatars} />
            <div className="dv-log-bar">
              <button aria-expanded={view === 'log'} onClick={() => toggleView('log')}>{view === 'log' ? '‹ Play' : `Log · ${plays.length}`}</button>
              <button aria-expanded={view === 'stats'} onClick={() => toggleView('stats')}>{view === 'stats' ? '‹ Play' : 'Stats'}</button>
              {canManage && (
                <>
                  <button disabled={busy || !canUndo} onClick={runUndo}><span aria-hidden="true">↶</span> Undo</button>
                  <button disabled={busy || !canRedo} onClick={runRedo}><span aria-hidden="true">↷</span> Redo</button>
                </>
              )}
            </div>
            {view === 'stats' ? (
              <PlayerStatsTable roster={roster} names={names} avatars={avatars} playerStats={playerStats} plays={plays} retossedIds={retossedIds} />
            ) : (
              <PlayLog
                plays={plays}
                names={{ full: fullNames, short: names, avatars }}
                scoreByEventId={uiHints?.score_by_event_id || {}}
                retossedIds={retossedIds}
                roster={roster}
                expanded={view === 'log'}
                busy={busy}
                onEdit={canScore ? openEdit : null}
                onRetoss={canScore && !pendingRetoss ? (play) => {
                  setView('play');
                  actions.retoss({ targetEventId: play.id, throwerId: play.thrower_id });
                } : null}
                onFifa={canScore && !pendingRetoss ? (play) => openEdit(play, 'fifa') : null}
              />
            )}
          </div>
          <ErrorBanner error={error} onRetry={actions.reload} />

          {view === 'play' && canScore && !isReady && (
            <>
              <div className="dv-turn-gap">
                {uiHints?.dice_back && !isReady && (
                  <div key={latestPlayId} className="dv-dice-back" aria-hidden="true">⚄ DICE BACK ⚂</div>
                )}
              </div>
              <div className="dv-throwers" role="group" aria-label="Thrower">
                {roster.all.map((id) => (
                  <button key={id} className="dv-player" disabled={busy || Boolean(pendingRetoss)} data-team={roster.leftPlayers.includes(id) ? roster.leftTeam : roster.rightTeam}
                    aria-pressed={throwerId === id} onClick={() => setThrowerId(id)}>
                    {throwerId === id && <span className="dv-up" aria-hidden="true">Up</span>}
                    <PlayerAvatar id={id} name={fullNames[id]} url={avatars[id]} size={32} />
                    <span className="dv-truncate">{names[id]}</span>
                  </button>
                ))}
              </div>
              <ScoringPad
                onRoof={openRoof}
                showHeading={Boolean(pendingRetoss)}
                roster={roster}
                names={names}
                avatars={avatars}
                throwerId={throwerId}
                heading={padHeading}
                disabled={busy}
                onRecord={recordPlay}
              />
            </>
          )}

          {view === 'play' && canScore && isReady && extension && (
            <div className="dv-extension">
              <div className="dv-pad-head">
                <h2>Offer a save?</h2>
                <button className="dv-pad-back" onClick={() => setExtension(null)}>Cancel</button>
              </div>
              <div className="dv-limits">
                {[high + 1, high + 2, high + 5].map((limit) => (
                  <button key={limit} aria-pressed={extension === limit} onClick={() => setExtension(limit)}>{limit}</button>
                ))}
              </div>
              <p>{score.join('–')} stays · {trailers} throw next</p>
              <button className="dv-btn dv-btn-block" disabled={busy} onClick={() => actions.extendGame(extension)}>Play to {extension}</button>
            </div>
          )}

          {view === 'play' && canScore && isReady && !extension && (
            <div className="dv-result dv-victory" data-team={score[0] > score[1] ? roster.leftTeam : roster.rightTeam}>
              <Celebration />
              <div className="dv-champs">
                {(score[0] > score[1] ? roster.leftPlayers : roster.rightPlayers).map((id) => (
                  <PlayerAvatar key={id} id={id} name={names[id]} url={avatars[id]} size={42} />
                ))}
                <svg viewBox="0 0 40 40" width="39" height="39" aria-hidden="true">
                  <g fill="#ffcb51" stroke="#97551d" strokeWidth="1.6" strokeLinejoin="round">
                    <path d="M10 7H2Q2 19 13 20L12 16Q6 15 6 10H10M30 7H38Q38 19 27 20L28 16Q34 15 34 10H30" />
                    <path d="M10 4H30Q30 21 22 23V29L28 32V35H12V32L18 29V23Q10 21 10 4Z" />
                  </g>
                  <path fill="#fff6d1" d="M20 7L22 11L26 11L23 14L24 18L20 16L16 18L17 14L14 11L18 11Z" />
                </svg>
              </div>
              <h2>{leaders} win!</h2>
              <button type="button" className="dv-btn dv-btn-primary dv-btn-lg dv-btn-block" disabled={busy} onClick={actions.finish}>Finish game</button>
              <button type="button" className="dv-btn dv-btn-danger dv-btn-plain dv-btn-block" onClick={() => setExtension(high + 2)}>Offer a save?</button>
            </div>
          )}

          {view === 'play' && isCompleted && (
            <div className="dv-result">
              <h2>{score[0] === score[1] ? `Tied ${leadingScore}` : `${leaders} won ${leadingScore}`}</h2>
              {isDemo && <button type="button" className="dv-btn dv-btn-primary dv-btn-lg dv-btn-block" onClick={actions.reset}>Play again</button>}
              {canManage && <button type="button" className="dv-btn dv-btn-plain dv-btn-block" disabled={busy} onClick={actions.reopen}>Reopen to fix a call</button>}
            </div>
          )}

          {!canManage && !isCompleted && (
            <button type="button" className="dv-btn dv-btn-primary" disabled={busy} onClick={actions.join}>Keep score</button>
          )}
          <p className="dv-sr" role="status">{!canManage && !isCompleted ? 'You’re watching' : lastPlayText}</p>
        </div>
      </main>

      <BottomSheet open={sheet === 'fifa'} onClose={closeSheet} title={`${names[editingPlay?.thrower_id]} missed`}>
        {editingPlay && (
          <FifaTable roster={roster} names={names} avatars={avatars} play={editingPlay} disabled={busy}
            onRecord={(play) => thenClose(() => actions.changeThrow({
              targetEventId: editingPlay.id, throwerId: editingPlay.thrower_id, ...play,
            }))()} />
        )}
        {editingPlay?.fifa && <button className="dv-btn dv-btn-block" onClick={thenClose(() => actions.changeThrow({
          targetEventId: editingPlay.id, throwerId: editingPlay.thrower_id, outcome: 'miss',
        }))}>Miss only</button>}
      </BottomSheet>

      <BottomSheet open={Boolean(editingPlay) && ['edit', 'who', 'result'].includes(sheet)} onClose={closeSheet}
        title={sheet === 'edit' ? `Edit throw ${plays.findIndex((p) => p.id === editingPlay?.id) + 1}` : sheet === 'who' ? 'Who threw?' : `${names[editThrowerId]} threw`}>
        {sheet === 'edit' && (
          <>
            <button className="dv-field" onClick={() => setSheet('who')}>Thrower
              <b><PlayerAvatar id={editThrowerId} name={names[editThrowerId]} url={avatars[editThrowerId]} size={28} />{names[editThrowerId]}</b> ›
            </button>
            <button className="dv-field" onClick={() => setSheet('result')}>Result
              <b>{editingPlay.catcher_id && names[editingPlay.catcher_id]} {resultLabel(editingPlay)}</b> ›
            </button>
            {['miss', 'fifa'].includes(editingPlay.outcome) && (
              <button className="dv-field" onClick={() => setSheet('fifa')}>FIFA <b>{editingPlay.fifa ? 'Edit' : 'Add'}</b> ›</button>
            )}
            <button className="dv-field dv-repeat" disabled={busy} onClick={thenClose(() => {
              setView('play');
              return actions.retoss({ targetEventId: editingPlay.id, throwerId: editingPlay.thrower_id });
            })}>Retoss for {names[editThrowerId]}</button>
            <button className="dv-btn dv-btn-plain dv-btn-danger dv-btn-block" disabled={busy} onClick={thenClose(() => actions.removeMistake(editingPlay.id))}>Remove play</button>
          </>
        )}
        {sheet === 'who' && (
          <div className="dv-throwers">
            {roster.all.map((id) => (
              <button key={id} className="dv-player" aria-pressed={editThrowerId === id} data-team={roster.leftPlayers.includes(id) ? roster.leftTeam : roster.rightTeam}
                onClick={() => {
                  setEditThrowerId(id);
                  setSheet('result');
                }}>
                <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={30} />
                <span className="dv-truncate">{names[id]}</span>
              </button>
            ))}
          </div>
        )}
        {sheet === 'result' && (
          <ScoringPad roster={roster} names={names} avatars={avatars} throwerId={editThrowerId} showHeading={false}
            disabled={busy} onRecord={(play) => thenClose(() => actions.changeThrow({ targetEventId: editingPlay.id, throwerId: editThrowerId, ...play }))()} />
        )}
      </BottomSheet>

      <BottomSheet open={sheet === 'menu'} onClose={closeSheet} title="Game options" subtitle={isDemo ? "Demo game · Nothing here is saved" : undefined}>
        <div className="dv-list">
          <div className="dv-row">
            <div className="dv-row-body">
              <p className="dv-row-title">Ranked</p>
              <p className="dv-small">{isDemo ? 'Just for show in a demo' : 'Counts toward everyone’s Elo'}</p>
            </div>
            <Switch label="Ranked" checked={match.ranked} disabled={busy} onChange={actions.toggleRanked} />
          </div>
          <div className="dv-row">
            <span className="dv-row-body dv-row-title">Animations</span>
            <Switch label="Animations" checked={motion} onChange={changeMotion} />
          </div>
          {canScore && (
            <>
              <button type="button" className="dv-row" onClick={() => { setScoreDraft(score); setSheet('score'); }}>
                <span className="dv-row-body">
                  <span className="dv-row-title block">Fix the score</span>
                  <span className="dv-small">If you missed some throws</span>
                </span>
                <ChevronRight size={20} />
              </button>
              <button type="button" className="dv-row" onClick={openRoof}>
                <span className="dv-row-body">
                  <span className="dv-row-title block">Off the roof</span>
                  <span className="dv-small">Ends the game as a 0–5 loss</span>
                </span>
                <ChevronRight size={20} />
              </button>
            </>
          )}
          {isDemo && <button type="button" className="dv-row dv-row-title" onClick={thenClose(actions.reset)}>Start over</button>}
          {!isDemo && <button type="button" className="dv-row dv-row-title" disabled={busy} onClick={thenClose(actions.leave)}>Stop keeping score</button>}
        </div>
      </BottomSheet>

      <BottomSheet open={sheet === 'score'} onClose={closeSheet} title="Fix the score" subtitle="Sets the score without adding throws to anyone’s stats.">
        <div className="dv-list">
          {[[leftNames, 0], [rightNames, 1]].map(([label, index]) => (
            <div key={index} className="dv-row">
              <span className="dv-row-body dv-row-title">{label}</span>
              <Stepper
                label={`${label} score`}
                value={scoreDraft[index]}
                onChange={(value) => setScoreDraft((draft) => draft.map((current, side) => (side === index ? value : current)))}
              />
            </div>
          ))}
        </div>
        <button
          type="button"
          className="dv-btn dv-btn-primary dv-btn-lg dv-btn-block"
          style={{ marginTop: 20 }}
          disabled={busy}
          onClick={thenClose(() => actions.catchUp(scoreDraft, 'partial'))}
        >
          Set score to {scoreDraft[0]}–{scoreDraft[1]}
        </button>
      </BottomSheet>

      <BottomSheet open={sheet === 'offroof'} onClose={closeSheet} title="Off roof">
        <div className="dv-throwers">
          {roster.all.map((id) => (
            <button key={id} className="dv-player" aria-pressed={id === editThrowerId}
              data-team={roster.leftPlayers.includes(id) ? roster.leftTeam : roster.rightTeam} onClick={() => setEditThrowerId(id)}>
              <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={32} />
              <span className="dv-truncate">{names[id]}</span>
            </button>
          ))}
        </div>
        <RoofConfirmation key={editThrowerId} disabled={busy}
          team={roster.leftPlayers.includes(editThrowerId) ? leftNames : rightNames}
          onConfirm={thenClose(() => actions.offRoof(editThrowerId))} />
      </BottomSheet>
    </div>
  );
}
