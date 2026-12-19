import React, { useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { diceV2Api, useDiceQuery } from '../client.js';
import { Empty, ErrorBanner, PlayerAvatar, QueryState, SegmentedControl, Stepper } from '../components/Primitives.jsx';
import RankedRow from '../components/RankedRow.jsx';
import TeamPicker from '../components/TeamPicker.jsx';
import { pickedPlayers, slotsFor, teamsAreComplete } from '../components/teamSlots.js';
import { newRequestKey, shortNames } from '../format.js';

const BLANK_MATCH = {
  format: '2v2',
  ranked: true,
  scores: [5, 3],
  players: [null, null, null, null],
  counts: {},
};

function matchFromGame(game) {
  const onTeam = (number) => game.players.filter((player) => player.team === number);
  const [blue, clay] = [onTeam(1), onTeam(2)];
  return {
    format: game.players.length === 2 ? '1v1' : '2v2',
    ranked: game.ranked,
    scores: [game.team1_score, game.team2_score],
    players: [blue[0] || null, blue[1] || null, clay[0] || null, clay[1] || null],
    counts: Object.fromEntries(game.players.map((player) => [
      player.user_id, { sinks: player.sinks || 0, self_sinks: player.self_sinks || 0 },
    ])),
  };
}

function toPayload(match, slots, editedGame) {
  const substitutes = new Set((editedGame?.players || [])
    .filter((player) => player.counts_for_group_stage === false)
    .map((player) => player.user_id));
  return {
    ranked: match.ranked,
    team1_score: match.scores[0],
    team2_score: match.scores[1],
    players: slots.map(({ index, team }) => {
      const id = match.players[index].user_id;
      return {
        user_id: id,
        team: team === 'blue' ? 1 : 2,
        sinks: match.counts[id]?.sinks || 0,
        self_sinks: match.counts[id]?.self_sinks || 0,
        ...(substitutes.has(id) ? { counts_for_group_stage: false } : {}),
      };
    }),
    ...(editedGame ? {
      tournament_id: editedGame.tournament_id ?? null,
      expected_updated_at: editedGame.updated_at,
    } : {}),
  };
}

function MatchForm({ auth, editedGame = null }) {
  const navigate = useNavigate();
  const [match, setMatch] = useState(() => (editedGame ? matchFromGame(editedGame) : BLANK_MATCH));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const lastAttempt = useRef({ fingerprint: '', key: '' });

  const change = (fields) => setMatch((current) => ({ ...current, ...fields }));
  const slots = slotsFor(match.format);
  const people = pickedPlayers(slots, match.players);
  const names = shortNames(Object.fromEntries(people.map((player) => [player.user_id, player.display_name])));
  const teamsReady = teamsAreComplete(slots, match.players);
  const tied = match.scores[0] === match.scores[1];

  const changeCount = (id, field, value) => change({
    counts: { ...match.counts, [id]: { sinks: 0, self_sinks: 0, ...match.counts[id], [field]: value } },
  });

  const save = async (event) => {
    event.preventDefault();
    if (!teamsReady || tied || saving) return;
    setSaving(true);
    setError(null);
    const payload = toPayload(match, slots, editedGame);
    try {
      let saved;
      if (editedGame) {
        saved = await diceV2Api.updateGame(auth.token, editedGame.id, payload);
      } else {
        const fingerprint = JSON.stringify(payload);
        if (lastAttempt.current.fingerprint !== fingerprint) {
          lastAttempt.current = { fingerprint, key: newRequestKey() };
        }
        saved = await diceV2Api.createGame(auth.token, payload, lastAttempt.current.key);
      }
      navigate(`/dice/game/${saved.id}`, { replace: true });
    } catch (failure) {
      setError(failure);
      setSaving(false);
    }
  };

  let saveLabel = editedGame ? 'Save changes' : 'Save result';
  if (saving) saveLabel = 'Saving…';
  else if (!teamsReady) saveLabel = 'Add everyone who played';
  else if (tied) saveLabel = 'Someone has to win';

  return (
    <form className="dv-stack-md" onSubmit={save}>
      <SegmentedControl
        ariaLabel="Match format"
        role="radiogroup"
        value={match.format}
        onChange={(format) => change({ format })}
        options={[{ value: '2v2', label: '2 on 2' }, { value: '1v1', label: '1 on 1' }]}
      />
      <TeamPicker
        slots={slots}
        players={match.players}
        onChangePlayers={(players) => change({ players })}
        scores={match.scores}
        onChangeScore={(side, value) => change({ scores: match.scores.map((score, index) => (index === side ? value : score)) })}
      />

      {people.length > 0 && (
        <div className="dv-list">
          <table className="dv-sinks">
            <thead><tr><th scope="col">Player</th><th scope="col">Sinks</th><th scope="col">Self-sinks</th></tr></thead>
            <tbody>
              {people.map((player) => (
                <tr key={player.user_id}>
                  <th scope="row">
                    <span className="flex items-center gap-2">
                      <PlayerAvatar id={player.user_id} name={player.display_name} url={player.avatar_url} size={28} />
                      <span>{names[player.user_id]}</span>
                    </span>
                  </th>
                  {[['sinks', 'sinks'], ['self_sinks', 'self-sinks']].map(([field, label]) => (
                    <td key={field}>
                      <Stepper
                        label={`${player.display_name} ${label}`}
                        value={match.counts[player.user_id]?.[field] || 0}
                        onChange={(value) => changeCount(player.user_id, field, value)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <RankedRow ranked={match.ranked} onChange={(ranked) => change({ ranked })} />
      <ErrorBanner error={error} title="Couldn’t save the match" />
      <button type="submit" disabled={!teamsReady || tied || saving} className="dv-btn dv-btn-primary dv-btn-lg dv-btn-block">
        {saveLabel}
      </button>
    </form>
  );
}

function EditMatch({ auth, gameId }) {
  const query = useDiceQuery(
    'games',
    `edit:${gameId}:${auth.user?.id}`,
    ({ signal }) => diceV2Api.getGame(gameId, auth.token, { reveal: true, signal }),
  );
  return (
    <QueryState query={query} errorTitle="Couldn’t load this match">
      {query.data && <MatchForm key={query.data.updated_at} auth={auth} editedGame={query.data} />}
    </QueryState>
  );
}

export default function LogMatchPage({ auth }) {
  const { gameId } = useParams();
  if (auth.loading) return null;
  if (!auth.token) {
    return (
      <Empty
        title="Sign in to log a match"
        message="Results count toward your Elo and stats."
        action={<button type="button" className="dv-btn dv-btn-primary" onClick={() => auth.signIn()}>Sign in</button>}
      />
    );
  }
  return gameId ? <EditMatch auth={auth} gameId={gameId} /> : <MatchForm auth={auth} />;
}
