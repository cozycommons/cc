import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Camera, ClipboardEdit, Play, Plus, Radio, Sparkles } from 'lucide-react';
import { diceV2Api, useDiceQuery } from '../client.js';
import PhotoStrip from '../components/PhotoStrip.jsx';
import PlayerPickerSheet from '../components/PlayerPickerSheet.jsx';
import {
  BottomSheet,
  EmptyCard,
  ErrorBanner,
  LoadingSkeleton,
  PlayerAvatar,
  SegmentedControl,
} from '../components/Primitives.jsx';

const DEFAULT_RULES = {
  contract_version: 1,
  ruleset_version: 1,
  scoring_version: 1,
  target_score: 5,
  win_by: 1,
  call_policy: {
    low_call_deadline: 'before_surface_contact',
    low_call_exceptions: [],
    short_boundary: 'center_line_is_short',
    midline_remedy: 'consume_attempt',
    dispute_authority: 'teams_or_designated_referee',
    uncertain_call_remedy: 'retoss',
  },
};

function formatDate(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

export default function PlayPage({ auth, openStartByDefault = false }) {
  const navigate = useNavigate();
  const [startOpen, setStartOpen] = useState(openStartByDefault);
  const [players, setPlayers] = useState(['', '', '', '']);
  const [ranked, setRanked] = useState(true);
  const [pickerSlot, setPickerSlot] = useState(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [gameLimit, setGameLimit] = useState(15);

  const liveQuery = useDiceQuery(
    'live',
    `ongoing:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getLiveGames(auth.token, { signal }),
    { enabled: Boolean(auth.token && auth.profile) },
  );

  const gamesQuery = useDiceQuery(
    'games',
    `recent:${gameLimit}:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getGames(gameLimit, 0, auth.token, { signal }),
  );

  const photosQuery = useDiceQuery(
    'photos',
    'recent:20',
    ({ signal }) => diceV2Api.getPhotos(20, auth.token, { signal }),
  );

  const profilesQuery = useDiceQuery(
    'profiles',
    'picker-all',
    ({ signal }) => diceV2Api.searchProfiles('', 500, { signal }),
    { enabled: startOpen },
  );

  const profiles = profilesQuery.data || [];
  const profileById = Object.fromEntries(profiles.map((p) => [p.user_id, p]));
  const liveGames = liveQuery.data || [];
  const recentGames = gamesQuery.data || [];
  const recentPhotos = photosQuery.data || [];

  const canCreate = players.every(Boolean) && new Set(players).size === 4;

  const handleStartLive = async (e) => {
    e.preventDefault();
    if (!canCreate || creating) return;
    setCreating(true);
    setCreateError('');
    try {
      const idempotencyKey = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `create-${Date.now()}`;
      const created = await diceV2Api.createLiveGame(
        auth.token,
        {
          team_order: ['blue', 'clay'],
          teams: { blue: players.slice(0, 2), clay: players.slice(2) },
          rules_snapshot: DEFAULT_RULES,
          ranked,
        },
        idempotencyKey,
      );
      setStartOpen(false);
      setPlayers(['', '', '', '']);
      navigate(`/dice/live/${created.id}`);
    } catch (err) {
      setCreateError(err.message || 'Could not start live game.');
    } finally {
      setCreating(false);
    }
  };

  const slotLabels = [
    { idx: 0, team: 'Blue', label: 'Blue — Player 1', color: 'var(--dice-sky)' },
    { idx: 1, team: 'Blue', label: 'Blue — Player 2', color: 'var(--dice-sky)' },
    { idx: 2, team: 'Clay', label: 'Clay — Player 1', color: 'var(--dice-clay)' },
    { idx: 3, team: 'Clay', label: 'Clay — Player 2', color: 'var(--dice-clay)' },
  ];

  return (
    <div className="space-y-6">
      {/* Hero Actions */}
      <section className="dice-v2-card p-4 space-y-3" aria-label="Quick actions">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="dice-v2-label">On the roof</p>
            <h1 className="dice-v2-display text-3xl mt-0.5">Play Dice</h1>
          </div>
          <Link
            to="/dice/demo"
            className="dice-v2-btn dice-v2-btn-secondary shrink-0"
            style={{ minHeight: 40, padding: '0 12px', fontSize: 13 }}
          >
            <Sparkles className="w-4 h-4" style={{ color: 'var(--dice-gold)' }} />
            Demo Game
          </Link>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            className="dice-v2-btn dice-v2-btn-primary w-full"
            style={{ minHeight: 48 }}
            onClick={() => (auth.token && auth.profile ? setStartOpen(true) : auth.signIn())}
          >
            <Plus className="w-4 h-4" />
            Start Live 2v2
          </button>
          <button
            type="button"
            className="dice-v2-btn dice-v2-btn-secondary w-full"
            style={{ minHeight: 48 }}
            onClick={() => (auth.token ? navigate('/dice/log') : auth.signIn())}
          >
            <ClipboardEdit className="w-4 h-4" />
            Log Result
          </button>
        </div>
      </section>

      {/* Active Live Games */}
      {auth.token && auth.profile && (
        <section className="space-y-3" aria-label="Live games">
          <div className="flex items-center justify-between">
            <h2 className="dice-v2-label flex items-center gap-1.5">
              <Radio className="w-3.5 h-3.5" style={{ color: 'var(--dice-clay)' }} />
              Live Now ({liveGames.length})
            </h2>
          </div>

          {liveQuery.error && <ErrorBanner error={liveQuery.error} onRetry={liveQuery.reload} />}
          {liveQuery.loading && !liveQuery.data ? (
            <LoadingSkeleton rows={1} />
          ) : liveQuery.error && !liveQuery.data ? null : liveGames.length === 0 ? (
            <EmptyCard
              title="No live games right now"
              message="Start a 2v2 live game to keep score one-handed, or try Demo Game to test scoring without saving."
            />
          ) : (
            <div className="space-y-2.5">
              {liveGames.map((game) => {
                const [left, right] = game.team_order || ['blue', 'clay'];
                const name = (uid) => game.player_names?.[uid] || 'Player';
                const leftNames = (game.teams?.[left] || []).map(name).join(' & ');
                const rightNames = (game.teams?.[right] || []).map(name).join(' & ');
                return (
                  <Link
                    key={game.id}
                    to={`/dice/live/${game.id}`}
                    className="dice-v2-card p-4 block hover:opacity-95 transition-opacity"
                  >
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <span
                        className="dice-v2-label px-2 py-0.5 rounded-full"
                        style={{ background: 'var(--dice-clay-soft)', color: 'var(--dice-clay)' }}
                      >
                        {game.status === 'ready_to_finish' ? 'Ready to finish' : 'Live'}
                      </span>
                      <span className="dice-v2-label">
                        {game.ranked ? 'Ranked' : 'Unranked'}
                      </span>
                    </div>
                    <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex -space-x-1.5">
                          {(game.teams?.[left] || []).map((uid) => (
                            <PlayerAvatar
                              key={uid}
                              name={name(uid)}
                              url={game.player_avatars?.[uid]}
                              size={26}
                            />
                          ))}
                        </div>
                        <p className="text-xs font-bold truncate" style={{ color: 'var(--dice-sky)' }}>
                          {leftNames}
                        </p>
                      </div>
                      <p className="dice-v2-display text-3xl dice-v2-mono px-1">
                        {game.score?.[0] ?? 0}–{game.score?.[1] ?? 0}
                      </p>
                      <div className="min-w-0 space-y-1 flex flex-col items-end">
                        <div className="flex -space-x-1.5">
                          {(game.teams?.[right] || []).map((uid) => (
                            <PlayerAvatar
                              key={uid}
                              name={name(uid)}
                              url={game.player_avatars?.[uid]}
                              size={26}
                            />
                          ))}
                        </div>
                        <p className="text-xs font-bold text-right truncate w-full" style={{ color: 'var(--dice-clay)' }}>
                          {rightNames}
                        </p>
                      </div>
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Community Photos Strip */}
      {recentPhotos.length > 0 && (
        <section className="space-y-2.5" aria-label="Photos">
          <h2 className="dice-v2-label flex items-center gap-1.5">
            <Camera className="w-3.5 h-3.5" style={{ color: 'var(--dice-clay)' }} />
            Photos ({recentPhotos.length})
          </h2>
          <PhotoStrip photos={recentPhotos} layout="strip" />
        </section>
      )}

      {/* Recent Completed Matches */}
      <section className="space-y-3" aria-label="Recent matches">
        <h2 className="dice-v2-label">Recent Matches</h2>

        {gamesQuery.error && <ErrorBanner error={gamesQuery.error} onRetry={gamesQuery.reload} />}
        {gamesQuery.loading && !gamesQuery.data ? (
          <LoadingSkeleton rows={3} />
        ) : gamesQuery.error && !gamesQuery.data ? null : recentGames.length === 0 ? (
          <EmptyCard title="No games yet" message="Logged and finished live matches appear here." />
        ) : (
          <div className="space-y-2.5">
            {recentGames.map((game) => {
              const team1 = (game.players || []).filter((p) => p.team === 1);
              const team2 = (game.players || []).filter((p) => p.team === 2);
              const t1Won = game.winner_team === 1;
              return (
                <Link
                  key={game.id}
                  to={`/dice/game/${game.id}`}
                  className="dice-v2-card p-3.5 block"
                >
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <span className="dice-v2-label">
                      {formatDate(game.played_at || game.created_at)}
                    </span>
                    <span className="dice-v2-label">
                      {game.ranked ? 'Ranked' : 'Unranked'}
                    </span>
                  </div>
                  <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex -space-x-1.5">
                        {team1.map((p) => (
                          <PlayerAvatar key={p.user_id} name={p.display_name} url={p.avatar_url} size={26} />
                        ))}
                      </div>
                      <p
                        className="text-xs truncate"
                        style={{
                          fontWeight: t1Won ? 700 : 500,
                          color: t1Won ? 'var(--dice-ink)' : 'var(--dice-ink-secondary)',
                        }}
                      >
                        {team1.map((p) => p.display_name).join(' & ')}
                      </p>
                    </div>
                    <p className="dice-v2-display text-2xl dice-v2-mono px-1.5">
                      {game.team1_score}–{game.team2_score}
                    </p>
                    <div className="min-w-0 space-y-1 flex flex-col items-end">
                      <div className="flex -space-x-1.5">
                        {team2.map((p) => (
                          <PlayerAvatar key={p.user_id} name={p.display_name} url={p.avatar_url} size={26} />
                        ))}
                      </div>
                      <p
                        className="text-xs truncate text-right w-full"
                        style={{
                          fontWeight: !t1Won ? 700 : 500,
                          color: !t1Won ? 'var(--dice-ink)' : 'var(--dice-ink-secondary)',
                        }}
                      >
                        {team2.map((p) => p.display_name).join(' & ')}
                      </p>
                    </div>
                  </div>
                </Link>
              );
            })}

            {recentGames.length >= gameLimit && (
              <button
                type="button"
                className="dice-v2-btn dice-v2-btn-secondary w-full"
                onClick={() => setGameLimit((n) => n + 20)}
              >
                Load more matches
              </button>
            )}
          </div>
        )}
      </section>

      {/* Start Live 2v2 Sheet */}
      <BottomSheet
        open={startOpen}
        onClose={() => setStartOpen(false)}
        title="Start Live 2v2"
        subtitle="Pick two teams and start keeping score"
      >
        <form className="space-y-4" onSubmit={handleStartLive}>
          {profilesQuery.error && (
            <ErrorBanner error={profilesQuery.error} onRetry={profilesQuery.reload} />
          )}

          <div className="space-y-2">
            {slotLabels.map((slot) => {
              const selected = profileById[players[slot.idx]];
              return (
                <button
                  key={slot.idx}
                  type="button"
                  onClick={() => setPickerSlot(slot.idx)}
                  className="w-full flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl text-left"
                  style={{
                    minHeight: 50,
                    background: 'var(--dice-bg)',
                    border: '1px solid var(--dice-border)',
                  }}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ background: slot.color }}
                    />
                    {selected ? (
                      <>
                        <PlayerAvatar name={selected.display_name} url={selected.avatar_url} size={28} />
                        <span className="font-semibold text-sm truncate">{selected.display_name}</span>
                      </>
                    ) : (
                      <span className="text-sm" style={{ color: 'var(--dice-ink-muted)' }}>
                        {slot.label}
                      </span>
                    )}
                  </span>
                  <span className="dice-v2-label shrink-0">
                    {selected ? 'Change' : 'Pick'}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="space-y-1.5">
            <span className="dice-v2-label block">Match type</span>
            <SegmentedControl
              ariaLabel="Match type"
              role="radiogroup"
              value={ranked ? 'ranked' : 'unranked'}
              onChange={(val) => setRanked(val === 'ranked')}
              options={[
                { value: 'ranked', label: 'Ranked (Elo)' },
                { value: 'unranked', label: 'Unranked' },
              ]}
            />
          </div>

          {createError && <ErrorBanner error={createError} title="Could not start game" />}

          <button
            type="submit"
            disabled={!canCreate || creating}
            className="dice-v2-btn dice-v2-btn-primary w-full"
            style={{ minHeight: 50 }}
          >
            <Play className="w-4 h-4" />
            {creating ? 'Starting…' : 'Start Live Game'}
          </button>
        </form>
      </BottomSheet>

      <PlayerPickerSheet
        open={pickerSlot !== null}
        onClose={() => setPickerSlot(null)}
        title={pickerSlot !== null ? slotLabels[pickerSlot].label : 'Pick player'}
        profiles={profiles}
        selectedId={pickerSlot !== null ? players[pickerSlot] : ''}
        disabledIds={players.filter((id, idx) => idx !== pickerSlot && id)}
        onSelect={(uid) => {
          if (pickerSlot === null) return;
          setPlayers((prev) => prev.map((val, idx) => (idx === pickerSlot ? uid : val)));
        }}
      />
    </div>
  );
}
