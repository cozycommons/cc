import React from 'react';
import { Link } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { joinNames, plural, shortNames } from '../format.js';
import { sinksBy } from '../homeStats.js';
import { AvatarPair, PlayerAvatar, Stepper } from './Primitives.jsx';

const MAX_SCORE_PIPS = 8;

export function ScorePips({ score, target }) {
  if (!target || target > MAX_SCORE_PIPS) return null;
  return (
    <div className="dv-pips" aria-hidden="true">
      {Array.from({ length: target }, (_, index) => <i key={index} data-on={index < score} />)}
    </div>
  );
}

function ChanceBar({ chance, testChance, leftTeam }) {
  const left = Math.round(chance * 100);
  const testLeft = testChance === null ? null : Math.round(testChance * 100);
  return (
    <div
      className="dv-chance"
      data-flipped={leftTeam === 'clay'}
      role="img"
      aria-label={`Left team has a ${left}% chance to win${testLeft === null ? '' : `, ${testLeft}% by the throw-by-throw odds being tested`}`}
    >
      <span>{left}% to win</span>
      <span className="dv-chance-track"><i style={{ width: `${left}%` }} /></span>
      <span>{100 - left}%</span>
      {testLeft !== null && (
        <span className="dv-chance-test">
          <span>{testLeft}%</span>
          <span>Throw by throw, testing</span>
          <span>{100 - testLeft}%</span>
        </span>
      )}
    </div>
  );
}

export function LiveBoard({ roster, score, target, chance, testChance = null, names, avatars, throwerId, onPickThrower }) {
  const sides = [
    { team: roster.leftTeam, players: roster.leftPlayers, score: score[0] },
    { team: roster.rightTeam, players: roster.rightPlayers, score: score[1] },
  ];
  return (
    <section className="dv-board" aria-label={`Score ${score[0]} to ${score[1]}`}>
      <div className="dv-board-sides">
        {sides.map((side) => (
          <div key={side.team} className="dv-side" data-team={side.team}>
            <p className="dv-num dv-score" data-testid={`score-${side.team}`}><span key={side.score}>{side.score}</span></p>
            <ScorePips score={side.score} target={target} />
            <div className="dv-side-players">
              {side.players.map((id) => {
                const content = (
                  <>
                    <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={32} />
                    <span className="dv-truncate">{names[id] || 'Player'}</span>
                  </>
                );
                return onPickThrower ? (
                  <button key={id} type="button" className="dv-player" aria-pressed={throwerId === id} onClick={() => onPickThrower(id)}>
                    {content}
                  </button>
                ) : <div key={id} className="dv-player">{content}</div>;
              })}
            </div>
          </div>
        ))}
      </div>
      {chance !== null && <ChanceBar chance={chance} testChance={testChance} leftTeam={roster.leftTeam} />}
    </section>
  );
}

export function LiveGameCard({ game }) {
  const [left, right] = game.team_order || ['blue', 'clay'];
  const names = shortNames(game.player_names || {});
  const side = (team, score) => {
    const ids = game.teams?.[team] || [];
    return (
      <div className="dv-side" data-team={team}>
        <p className="dv-num dv-score">{score}</p>
        <AvatarPair
          size={32}
          players={ids.map((id) => ({ user_id: id, display_name: names[id], avatar_url: game.player_avatars?.[id] }))}
        />
        <p className="dv-side-names">{joinNames(ids.map((id) => names[id] || 'Player'))}</p>
      </div>
    );
  };
  return (
    <Link to={`/dice/live/${game.id}`} className="dv-board dv-board-compact block">
      <span className="dv-live-tag">{game.status === 'ready_to_finish' ? 'Game point' : 'Live'}</span>
      <div className="dv-board-sides">
        {side(left, game.score?.[0] ?? 0)}
        {side(right, game.score?.[1] ?? 0)}
      </div>
    </Link>
  );
}

function playerDetails(game, player) {
  const details = [];
  if (player.elo_before != null && player.elo_after != null) {
    const change = Math.round(player.elo_after) - Math.round(player.elo_before);
    details.push(`${change > 0 ? '+' : change < 0 ? '−' : ''}${Math.abs(change)} Elo`);
  }
  const { sinks, selfSinks } = sinksBy(game, player);
  if (sinks) details.push(plural(sinks, 'sink'));
  if (selfSinks) details.push(plural(selfSinks, 'self-sink'));
  return details;
}

function shortNamesOf(players) {
  return shortNames(Object.fromEntries(players.map((player) => [player.user_id, player.display_name])));
}

export function FinalBoard({ game }) {
  const names = shortNamesOf(game.players || []);
  return (
    <section className="dv-board" aria-label={`Final score ${game.team1_score} to ${game.team2_score}`}>
      <div className="dv-board-sides">
        {[[1, 'blue', game.team1_score], [2, 'clay', game.team2_score]].map(([number, team, score]) => (
          <div key={team} className="dv-side" data-team={team}>
            <p className="dv-num dv-score" style={{ marginBottom: 14 }}>{score}</p>
            <div className="dv-side-players">
              {(game.players || []).filter((player) => player.team === number).map((player) => {
                const content = (
                  <>
                    <PlayerAvatar id={player.user_id} name={player.display_name} url={player.avatar_url} size={34} />
                    <span className="dv-row-body">
                      <span className="dv-truncate block">{names[player.user_id]}</span>
                      {playerDetails(game, player).map((detail) => <span key={detail} className="dv-player-detail">{detail}</span>)}
                    </span>
                  </>
                );
                return String(player.user_id).startsWith('anon-')
                  ? <div key={player.user_id} className="dv-player">{content}</div>
                  : <Link key={player.user_id} to={`/dice/profile/${player.user_id}`} className="dv-player">{content}</Link>;
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function TeamPickerBoard({ slots, players, onPickSlot, scores = null, onChangeScore = null }) {
  const names = shortNamesOf(players.filter(Boolean));
  return (
    <section className="dv-board" aria-label="Teams">
      <div className="dv-board-sides">
        {['blue', 'clay'].map((team, sideIndex) => (
          <div key={team} className="dv-side" data-team={team}>
            <p className="dv-small" style={{ marginBottom: 10, color: '#FFFFFF', fontWeight: 600 }}>
              {team === 'blue' ? 'Blue team' : 'Clay team'}
            </p>
            {scores && (
              <div className="dv-board-stepper">
                <Stepper large label={`${team} score`} value={scores[sideIndex]} onChange={(value) => onChangeScore(sideIndex, value)} />
              </div>
            )}
            <div className="dv-side-players">
              {slots.filter((slot) => slot.team === team).map((slot) => {
                const player = players[slot.index];
                return (
                  <button
                    key={slot.index}
                    type="button"
                    className="dv-player"
                    data-empty={!player}
                    aria-label={player ? `Change ${player.display_name}` : `Add ${team} player`}
                    onClick={() => onPickSlot(slot.index)}
                  >
                    {player ? (
                      <>
                        <PlayerAvatar id={player.user_id} name={player.display_name} url={player.avatar_url} size={32} />
                        <span className="dv-truncate">{names[player.user_id]}</span>
                      </>
                    ) : (
                      <>
                        <Plus size={20} style={{ flex: 'none' }} />
                        <span>Add player</span>
                      </>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
