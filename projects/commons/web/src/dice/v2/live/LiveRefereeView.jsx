import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, ChevronRight, MoreHorizontal, Undo2 } from 'lucide-react';
import { LiveBoard } from '../components/Board.jsx';
import {
  BottomSheet,
  ErrorBanner,
  LoadingSkeleton,
  PlayerAvatar,
  Stepper,
  Switch,
} from '../components/Primitives.jsx';
import { describePlay, isThrow, joinNames, leadPlayerId, shortNames } from '../format.js';
import PlayerStatsTable from './PlayerStatsTable.jsx';
import ScoringPad from './ScoringPad.jsx';
import SinkPeek from './SinkPeek.jsx';

const MAX_SHOWN_PLAYS = 50;
const TOAST_MS = 6000;

function readRoster(match) {
  const [leftTeam, rightTeam] = match?.team_order || ['blue', 'clay'];
  const leftPlayers = match?.teams?.[leftTeam] || [];
  const rightPlayers = match?.teams?.[rightTeam] || [];
  return { leftTeam, rightTeam, leftPlayers, rightPlayers, all: [...leftPlayers, ...rightPlayers] };
}

function LiveHeader({ title, subtitle, onMenu, children }) {
  const navigate = useNavigate();
  return (
    <header className="dv-header">
      <div className="dv-header-inner">
        <button type="button" aria-label="Back to Play" className="dv-icon-btn dv-icon-btn-start" onClick={() => navigate('/dice')}>
          <ArrowLeft size={24} />
        </button>
        <div className="dv-header-text">
          <h1 className="dv-title dv-title-live">{title}</h1>
          {subtitle && <p className="dv-header-sub">{subtitle}</p>}
        </div>
        {children}
        {onMenu && (
          <button type="button" aria-label="Game options" className="dv-icon-btn dv-icon-btn-end" onClick={onMenu}>
            <MoreHorizontal size={24} />
          </button>
        )}
      </div>
    </header>
  );
}

function PlayLog({ plays, names, scoreByEventId, retossedIds, roster, onEdit }) {
  if (plays.length === 0) return <p className="dv-note" style={{ paddingLeft: 8 }}>Every throw you record shows up here. Tap one to fix it.</p>;
  return (
    <ol className="dv-list dv-plays">
      {[...plays].reverse().slice(0, MAX_SHOWN_PLAYS).map((play) => {
        const index = plays.indexOf(play);
        const score = scoreByEventId[play.id];
        const previous = scoreByEventId[plays[index - 1]?.id] || [0, 0];
        const scoringTeam = score && (score[0] > previous[0] ? roster.leftTeam : score[1] > previous[1] ? roster.rightTeam : undefined);
        const playerId = leadPlayerId(play);
        return (
          <li key={play.id} className="dv-row-group">
            <button
              type="button"
              className="dv-row"
              data-void={retossedIds.has(play.id)}
              disabled={!onEdit || !isThrow(play)}
              onClick={() => onEdit(play)}
            >
              {playerId && <PlayerAvatar id={playerId} name={names.full[playerId]} url={names.avatars[playerId]} size={30} />}
              <span className="dv-row-body">{describePlay(play, names.short)}</span>
              {score && <span className="dv-num dv-play-score" data-team={scoringTeam}>{score[0]}–{score[1]}</span>}
            </button>
          </li>
        );
      })}
    </ol>
  );
}

export default function LiveRefereeView({ controller }) {
  const {
    isDemo, loading, busy, error, match, uiHints, leftChance, canScore, isJoined, lastToast, clearToast, actions,
  } = controller;

  const [throwerId, setThrowerId] = useState('');
  const [sheet, setSheet] = useState(null);
  const [scoreDraft, setScoreDraft] = useState([0, 0]);
  const [editingPlay, setEditingPlay] = useState(null);
  const [editThrowerId, setEditThrowerId] = useState('');
  const [keepScoring, setKeepScoring] = useState(false);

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
    if (!isReady) setKeepScoring(false);
  }, [isReady]);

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
  const target = match.rules_snapshot?.target_score || 5;
  const isCompleted = match.status === 'completed';
  const pendingRetoss = uiHints?.pending_retoss || null;
  const retossedIds = new Set(uiHints?.retossed_event_ids || []);
  const playerStats = match.projection?.player_stats || match.projection?.recorded_stats?.players || {};
  const winBy = match.rules_snapshot?.win_by || 1;
  const sinkPoints = match.rules_snapshot?.scoring_version === 1 ? 1 : 2;
  const chance = isCompleted ? null : leftChance;
  const teamNames = (ids) => joinNames(ids.map((id) => names[id] || 'Player'));
  const leftNames = teamNames(roster.leftPlayers);
  const rightNames = teamNames(roster.rightPlayers);
  const leaders = score[0] > score[1] ? leftNames : rightNames;
  const trailers = score[0] > score[1] ? rightNames : leftNames;
  const leadingScore = `${Math.max(...score)}–${Math.min(...score)}`;
  const canManage = isDemo || isJoined;
  const showFinish = isReady && !keepScoring;

  const offerSave = () => {
    const trailingPlayers = score[0] > score[1] ? roster.rightPlayers : roster.leftPlayers;
    const lastToThrow = plays.findLast((play) => trailingPlayers.includes(play.thrower_id))?.thrower_id;
    setKeepScoring(true);
    setThrowerId(trailingPlayers.find((id) => id !== lastToThrow));
  };

  const recordPlay = (play) => actions.recordThrow({
    throwerId,
    ...(pendingRetoss?.event_id ? { replayOf: pendingRetoss.event_id } : {}),
    ...play,
  });

  const runUndo = async () => {
    if (lastToast?.onUndo) {
      await lastToast.onUndo();
      clearToast();
    } else {
      await actions.undo();
    }
  };

  const openEdit = (play) => {
    setEditingPlay(play);
    setEditThrowerId(play.thrower_id);
    setSheet('edit');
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
    <div data-busy={busy}>
      <LiveHeader
        title={isDemo ? 'Demo game' : isCompleted ? 'Final score' : 'Live game'}
        subtitle={isDemo ? 'Nothing here is saved' : `First to ${target}, win by ${winBy}, ${match.ranked ? 'ranked' : 'unranked'}`}
        onMenu={canManage ? () => setSheet('menu') : null}
      >
        {latestPlay?.outcome === 'sink' && <SinkPeek key={latestPlay.sequence} />}
      </LiveHeader>

      <main className="dv-live-main">
        <div className="dv-live-table" data-fill={canScore || isCompleted}>
          <LiveBoard
            roster={roster}
            score={score}
            target={target}
            chance={chance}
            names={names}
            avatars={avatars}
            throwerId={throwerId}
            onPickThrower={canScore && !showFinish ? setThrowerId : null}
          />

          <ErrorBanner error={error} onRetry={actions.reload} />

          {canScore && !showFinish && (
            <ScoringPad
              roster={roster}
              names={names}
              avatars={avatars}
              throwerId={throwerId}
              heading={padHeading}
            sinkPoints={sinkPoints}
            action={isReady && <button type="button" className="dv-pad-back" disabled={busy} onClick={() => setKeepScoring(false)}>No save, finish</button>}
              disabled={busy}
              onRecord={recordPlay}
            />
          )}

          {canScore && showFinish && (
            <div className="dv-result">
              <h2>{leaders} win {leadingScore}</h2>
              <button type="button" className="dv-btn dv-btn-primary dv-btn-lg dv-btn-block" disabled={busy} onClick={actions.finish}>Finish game</button>
              <button type="button" className="dv-btn dv-btn-plain dv-btn-block" onClick={offerSave}>Give {trailers} a last chance</button>
            </div>
          )}

          {isCompleted && (
            <div className="dv-result">
              <h2>{score[0] === score[1] ? `Tied ${leadingScore}` : `${leaders} won ${leadingScore}`}</h2>
              {isDemo && <button type="button" className="dv-btn dv-btn-primary dv-btn-lg dv-btn-block" onClick={actions.reset}>Play again</button>}
              {canManage && <button type="button" className="dv-btn dv-btn-plain dv-btn-block" disabled={busy} onClick={actions.reopen}>Reopen to fix a call</button>}
            </div>
          )}
        </div>

        <section className="dv-section" style={{ marginTop: 32 }}>
          <h2 className="dv-h2" style={{ paddingLeft: 8 }}>Plays</h2>
          <PlayLog
            plays={plays}
            names={{ full: fullNames, short: names, avatars }}
            scoreByEventId={uiHints?.score_by_event_id || {}}
            retossedIds={retossedIds}
            roster={roster}
            onEdit={canScore ? openEdit : null}
          />
        </section>

        <section className="dv-section" style={{ marginTop: 32 }}>
          <h2 className="dv-h2" style={{ paddingLeft: 8 }}>Player stats</h2>
          <PlayerStatsTable roster={roster} names={names} avatars={avatars} playerStats={playerStats} />
        </section>
      </main>

      <div className="dv-lastplay">
        <div className="dv-lastplay-inner">
          <p className="dv-lastplay-text" role="status">{!canManage && !isCompleted ? 'You’re watching' : lastPlayText}</p>
          {!canManage && !isCompleted ? (
            <button type="button" className="dv-btn dv-btn-primary" disabled={busy} onClick={actions.join}>Keep score</button>
          ) : canUndo && (
            <button type="button" className="dv-btn dv-btn-primary" disabled={busy} onClick={runUndo}>
              <Undo2 size={20} />
              Undo
            </button>
          )}
        </div>
      </div>

      <BottomSheet open={sheet === 'edit' && Boolean(editingPlay)} onClose={closeSheet} title="Fix this play" subtitle={editingPlay ? describePlay(editingPlay, names) : ''}>
        {editingPlay && (
          <div data-busy={busy}>
            <p className="dv-h2" style={{ marginBottom: 8 }}>Who threw?</p>
            <div className="dv-pad-grid">
              {[roster.leftPlayers, roster.rightPlayers].map((players, sideIndex) => (
                <div key={sideIndex} className="dv-edit-side" data-team={sideIndex === 0 ? roster.leftTeam : roster.rightTeam}>
                  {players.map((id) => (
                    <button key={id} type="button" className="dv-player" aria-pressed={editThrowerId === id} onClick={() => setEditThrowerId(id)}>
                      <PlayerAvatar id={id} name={fullNames[id]} url={avatars[id]} size={30} />
                      <span className="dv-truncate">{names[id]}</span>
                    </button>
                  ))}
                </div>
              ))}
            </div>
            <div style={{ marginTop: 16 }}>
              <ScoringPad
                roster={roster}
                names={names}
                avatars={avatars}
                throwerId={editThrowerId}
                heading="What happened?"
                sinkPoints={sinkPoints}
                disabled={busy}
                onRecord={(play) => thenClose(() => actions.changeThrow({ targetEventId: editingPlay.id, throwerId: editThrowerId, ...play }))()}
              />
            </div>
            <div className="dv-pair" style={{ marginTop: 20 }}>
              <button
                type="button"
                className="dv-btn dv-btn-plain"
                disabled={busy}
                onClick={thenClose(() => actions.retoss({ targetEventId: editingPlay.id, throwerId: editingPlay.thrower_id }))}
              >
                Call a retoss
              </button>
              <button type="button" className="dv-btn dv-btn-plain dv-btn-danger" disabled={busy} onClick={thenClose(() => actions.removeMistake(editingPlay.id))}>
                Remove play
              </button>
            </div>
          </div>
        )}
      </BottomSheet>

      <BottomSheet open={sheet === 'menu'} onClose={closeSheet} title="Game options">
        <div className="dv-list">
          <div className="dv-row">
            <div className="dv-row-body">
              <p className="dv-row-title">Ranked</p>
              <p className="dv-small">{isDemo ? 'Just for show in a demo' : 'Counts toward everyone’s Elo'}</p>
            </div>
            <Switch label="Ranked" checked={match.ranked} disabled={busy} onChange={actions.toggleRanked} />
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
              <button type="button" className="dv-row" onClick={() => setSheet('offroof')}>
                <span className="dv-row-body">
                  <span className="dv-row-title block">Off the roof</span>
                  <span className="dv-small">Ends the game as a 0–{target} loss</span>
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

      <BottomSheet open={sheet === 'offroof'} onClose={closeSheet} title="Who threw it off the roof?" subtitle={`Their team loses 0–${target} right away. You can undo it.`}>
        <div className="dv-list">
          {roster.all.map((id) => (
            <button key={id} type="button" className="dv-row" disabled={busy} onClick={thenClose(() => actions.offRoof(id))}>
              <PlayerAvatar id={id} name={fullNames[id]} url={avatars[id]} size={40} />
              <span className="dv-row-body dv-row-title">{fullNames[id] || 'Player'}</span>
            </button>
          ))}
        </div>
      </BottomSheet>
    </div>
  );
}
