import React, { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { diceV2Api, useDiceQuery } from '../client.js';
import MatchList from '../components/MatchList.jsx';
import { AvatarPair, Empty, ErrorBanner, PlayerAvatar, QueryState, SegmentedControl } from '../components/Primitives.jsx';
import { dayLabel, plural } from '../format.js';

const FACES_SHOWN = 5;

function playerCount(tournament) {
  return tournament.enrolled_count ?? tournament.enrolled_players?.length ?? 0;
}

export function EventsListPage({ auth }) {
  const query = useDiceQuery(
    'tournaments',
    `list:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getTournaments(auth.token, { signal }),
  );
  const tournaments = query.data || [];
  return (
    <QueryState query={query} rows={3} errorTitle="Couldn’t load events" isEmpty={tournaments.length === 0} empty={<Empty title="No tournaments yet" message="They show up here as soon as one is set up." />}>
      <div className="dv-list">
        {tournaments.map((tournament) => (
          <Link key={tournament.id} to={`/dice/tournament/${tournament.id}`} className="dv-row" style={{ padding: 16 }}>
            <span className="dv-row-body dv-stack-sm">
              <span className="block">
                <span className="dv-h2 block">{tournament.name}</span>
                <span className="dv-small block">{dayLabel(tournament.starts_at)}, {plural(playerCount(tournament), 'player')}</span>
              </span>
              {tournament.enrolled_players?.length > 0 && <AvatarPair players={tournament.enrolled_players.slice(0, FACES_SHOWN)} size={30} />}
            </span>
            <ChevronRight size={20} />
          </Link>
        ))}
      </div>
    </QueryState>
  );
}

function PlayersSection({ players }) {
  if (players.length === 0) return <Empty title="No one’s in yet" message="Be the first to join." />;
  return (
    <div className="dv-list">
      {players.map((player) => (
        <div key={player.user_id} className="dv-row">
          <PlayerAvatar id={player.user_id} name={player.display_name} url={player.avatar_url} size={34} />
          <span className="dv-row-title dv-truncate">{player.display_name}</span>
        </div>
      ))}
    </div>
  );
}

function VirtualSection({ auth, tournamentId }) {
  const isPlayer = Boolean(auth.token && auth.profile);
  const query = useDiceQuery(
    'virtual',
    `lb:${tournamentId}:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getVirtualLeaderboard(auth.token, tournamentId, { signal }),
    { enabled: isPlayer },
  );
  if (!isPlayer) return <Empty title="Sign in for Virtual Dice" message="See who’s calling the matches right." />;
  const rows = query.data || [];
  return (
    <QueryState query={query} errorTitle="Couldn’t load Virtual Dice" isEmpty={rows.length === 0} empty={<Empty title="No bankrolls yet" message="Players can open one once matches start." />}>
      <div className="dv-list">
        {rows.map((row) => (
          <div key={row.user_id} className="dv-row">
            <span className="dv-num dv-rank">{row.rank}</span>
            <span className="dv-row-body dv-row-title dv-truncate">{row.display_name}</span>
            <span className="dv-num dv-row-value">{row.balance}</span>
          </div>
        ))}
      </div>
    </QueryState>
  );
}

export function EventDetailPage({ auth }) {
  const { tournamentId } = useParams();
  const [section, setSection] = useState('players');
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState(null);
  const query = useDiceQuery(
    'tournaments',
    `detail:${tournamentId}:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getTournament(tournamentId, auth.token, { signal }),
  );

  const tournament = query.data;
  if (!tournament) {
    return (
      <QueryState
        query={query}
        errorTitle={query.error?.status === 404 ? 'Tournament not found' : 'Could not load tournament'}
      />
    );
  }

  const players = tournament.enrolled_players || [];
  const matches = tournament.completed_games || [];
  const isIn = players.some((player) => player.user_id === auth.user?.id);

  const toggleJoin = async () => {
    setSaving(true);
    setActionError(null);
    try {
      if (isIn) await diceV2Api.unenrollFromTournament(auth.token, tournament.id, auth.user.id);
      else await diceV2Api.enrollInTournament(auth.token, tournament.id);
    } catch (failure) {
      setActionError(failure);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="dv-stack-md">
      <section>
        <h2 className="dv-title" style={{ whiteSpace: 'normal', fontSize: 22 }}>{tournament.name}</h2>
        <p className="dv-note">{dayLabel(tournament.starts_at)}</p>
        {tournament.description && <p style={{ marginTop: 12 }}>{tournament.description}</p>}
        {auth.token && (
          <button type="button" className={`dv-btn dv-btn-block ${isIn ? '' : 'dv-btn-primary dv-btn-lg'}`} style={{ marginTop: 20 }} disabled={saving} onClick={toggleJoin}>
            {isIn ? 'Leave tournament' : 'Join tournament'}
          </button>
        )}
      </section>
      <ErrorBanner error={actionError} title={isIn ? 'Couldn’t leave' : 'Couldn’t join'} />
      <SegmentedControl
        ariaLabel="Tournament sections"
        value={section}
        onChange={setSection}
        options={[
          { value: 'players', label: `Players ${players.length}` },
          { value: 'matches', label: `Matches ${matches.length}` },
          { value: 'virtual', label: 'Virtual Dice' },
        ]}
      />
      {section === 'players' && <PlayersSection players={players} />}
      {section === 'matches' && (matches.length
        ? <MatchList games={matches} />
        : <Empty title="No results yet" message="Finished tournament matches show up here." />)}
      {section === 'virtual' && <VirtualSection auth={auth} tournamentId={tournamentId} />}
    </div>
  );
}
