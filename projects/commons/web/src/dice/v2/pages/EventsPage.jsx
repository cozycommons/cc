import React, { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Calendar, Coins, Users } from 'lucide-react';
import { diceV2Api, useDiceQuery } from '../client.js';
import {
  EmptyCard,
  ErrorBanner,
  LoadingSkeleton,
  PlayerAvatar,
  SegmentedControl,
} from '../components/Primitives.jsx';

function formatDateTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return '';
  }
}

export function EventsListPage({ auth }) {
  const query = useDiceQuery(
    'tournaments',
    `list:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getTournaments(auth.token, { signal }),
  );

  const tournaments = query.data || [];

  return (
    <div className="space-y-4">
      <div>
        <p className="dice-v2-label">Tournaments</p>
        <h1 className="dice-v2-display text-3xl mt-0.5">Events</h1>
      </div>

      {query.error && <ErrorBanner error={query.error} onRetry={query.reload} />}
      {query.loading && !query.data ? (
        <LoadingSkeleton rows={3} />
      ) : query.error && !query.data ? null : tournaments.length === 0 ? (
        <EmptyCard title="No tournaments yet" message="Upcoming and past tournaments will show up here." />
      ) : (
        <div className="space-y-3">
          {tournaments.map((t) => (
            <Link
              key={t.id}
              to={`/dice/tournament/${t.id}`}
              className="dice-v2-card p-4 block space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="dice-v2-label flex items-center gap-1.5">
                  <Calendar className="w-3.5 h-3.5" />
                  {formatDateTime(t.starts_at)}
                </span>
                <span className="dice-v2-label flex items-center gap-1">
                  <Users className="w-3.5 h-3.5" />
                  {t.enrolled_count ?? t.enrolled_players?.length ?? 0}
                </span>
              </div>
              <h2 className="dice-v2-display text-2xl">{t.name}</h2>
              {t.description && (
                <p className="text-sm line-clamp-2" style={{ color: 'var(--dice-ink-secondary)' }}>
                  {t.description}
                </p>
              )}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

export function EventDetailPage({ auth }) {
  const { tournamentId } = useParams();
  const [section, setSection] = useState('overview');
  const [enrolling, setEnrolling] = useState(false);
  const [actionError, setActionError] = useState('');

  const query = useDiceQuery(
    'tournaments',
    `detail:${tournamentId}:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getTournament(tournamentId, auth.token, { signal }),
  );

  const virtualQuery = useDiceQuery(
    'virtual',
    `lb:${tournamentId}:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getVirtualLeaderboard(auth.token, tournamentId, { signal }),
    { enabled: section === 'virtual' && Boolean(auth.token && auth.profile) },
  );

  if (query.loading && !query.data) return <LoadingSkeleton rows={4} />;
  if (query.error && !query.data) {
    return (
      <ErrorBanner
        title={query.error.status === 404 ? 'Tournament not found' : 'Could not load tournament'}
        error={query.error}
        onRetry={query.reload}
      />
    );
  }

  const tournament = query.data;
  if (!tournament) return null;

  const isEnrolled = Boolean(
    auth.user?.id && (tournament.enrolled_players || []).some((p) => p.user_id === auth.user.id),
  );

  const toggleEnroll = async () => {
    if (!auth.token || enrolling) return;
    setEnrolling(true);
    setActionError('');
    try {
      if (isEnrolled) {
        await diceV2Api.unenrollFromTournament(auth.token, tournament.id, auth.user.id);
      } else {
        await diceV2Api.enrollInTournament(auth.token, tournament.id);
      }
      query.reload();
    } catch (err) {
      setActionError(err.message || 'Could not update enrollment.');
    } finally {
      setEnrolling(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="dice-v2-card p-4 space-y-3">
        <span className="dice-v2-label">{formatDateTime(tournament.starts_at)}</span>
        <h1 className="dice-v2-display text-3xl">{tournament.name}</h1>
        {tournament.description && (
          <p className="text-sm" style={{ color: 'var(--dice-ink-secondary)' }}>
            {tournament.description}
          </p>
        )}

        {auth.token && (
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              disabled={enrolling}
              onClick={toggleEnroll}
              className={`dice-v2-btn ${isEnrolled ? 'dice-v2-btn-secondary' : 'dice-v2-btn-primary'}`}
            >
              {enrolling ? 'Updating…' : isEnrolled ? 'Leave tournament' : 'Join tournament'}
            </button>
          </div>
        )}
        {actionError && <ErrorBanner error={actionError} />}
      </div>

      <SegmentedControl
        ariaLabel="Tournament sections"
        value={section}
        onChange={setSection}
        options={[
          { value: 'overview', label: `Players (${tournament.enrolled_players?.length || 0})` },
          { value: 'games', label: `Matches (${tournament.completed_games?.length || 0})` },
          { value: 'virtual', label: 'Virtual Dice' },
        ]}
      />

      {section === 'overview' && (
        <div className="dice-v2-card divide-y" style={{ borderColor: 'var(--dice-border)' }}>
          {(tournament.enrolled_players || []).length === 0 ? (
            <p className="p-4 text-sm text-center" style={{ color: 'var(--dice-ink-secondary)' }}>
              No players enrolled yet.
            </p>
          ) : (
            (tournament.enrolled_players || []).map((p) => (
              <div key={p.user_id} className="flex items-center gap-3 px-4 py-3">
                <PlayerAvatar name={p.display_name} url={p.avatar_url} size={32} />
                <span className="text-sm font-semibold">{p.display_name}</span>
              </div>
            ))
          )}
        </div>
      )}

      {section === 'games' && (
        <div className="space-y-2.5">
          {(tournament.completed_games || []).length === 0 ? (
            <EmptyCard title="No completed matches" message="Tournament matches will appear here." />
          ) : (
            (tournament.completed_games || []).map((game) => {
              const t1 = (game.players || []).filter((p) => p.team === 1).map((p) => p.display_name).join(' & ');
              const t2 = (game.players || []).filter((p) => p.team === 2).map((p) => p.display_name).join(' & ');
              return (
                <Link key={game.id} to={`/dice/game/${game.id}`} className="dice-v2-card p-3.5 block">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
                    <p className="text-sm font-semibold truncate">{t1}</p>
                    <p className="dice-v2-display text-2xl dice-v2-mono">{game.team1_score}–{game.team2_score}</p>
                    <p className="text-sm font-semibold text-right truncate">{t2}</p>
                  </div>
                </Link>
              );
            })
          )}
        </div>
      )}

      {section === 'virtual' && (
        <div className="space-y-3">
          {!auth.token ? (
            <EmptyCard
              title="Sign in for Virtual Dice"
              message="View the virtual bankroll leaderboard and pregame picks."
            />
          ) : (
            <>
              {virtualQuery.error && <ErrorBanner error={virtualQuery.error} onRetry={virtualQuery.reload} />}
              {virtualQuery.loading && !virtualQuery.data ? (
                <LoadingSkeleton rows={3} />
              ) : (virtualQuery.data || []).length === 0 ? (
                <EmptyCard
                  title="No virtual bankrolls yet"
                  message="Enrolled players can open a virtual bankroll once tournament matches start."
                />
              ) : (
                <div className="dice-v2-card divide-y" style={{ borderColor: 'var(--dice-border)' }}>
                  {(virtualQuery.data || []).map((row) => (
                    <div key={row.user_id} className="flex items-center justify-between gap-3 px-4 py-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="dice-v2-mono text-xs font-bold w-6" style={{ color: 'var(--dice-ink-muted)' }}>
                          #{row.rank}
                        </span>
                        <span className="text-sm font-semibold truncate">{row.display_name}</span>
                      </div>
                      <span className="dice-v2-mono text-sm font-bold flex items-center gap-1">
                        <Coins className="w-3.5 h-3.5" style={{ color: 'var(--dice-gold)' }} />
                        {row.balance}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
