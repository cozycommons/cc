import React, { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Flame, Search } from 'lucide-react';
import { diceV2Api, useDiceQuery } from '../client.js';
import {
  EmptyCard,
  ErrorBanner,
  LoadingSkeleton,
  PlayerAvatar,
  SegmentedControl,
} from '../components/Primitives.jsx';

const TABS = [
  { value: 'elo', label: 'Elo' },
  { value: 'duos', label: 'Duos' },
  { value: 'sinks', label: 'Sinks' },
  { value: 'streaks', label: 'Streaks' },
];

export default function RanksPage({ auth, initialTab = null }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlTab = searchParams.get('tab');
  const activeTab = TABS.some((t) => t.value === urlTab)
    ? urlTab
    : (initialTab || 'elo');

  const [query, setQuery] = useState('');
  const [sinkMode, setSinkMode] = useState('sinks');

  const setTab = (next) => {
    const params = new URLSearchParams(searchParams);
    params.set('tab', next);
    // Replace history entry so Back never traps users replaying tab clicks.
    setSearchParams(params, { replace: true });
  };

  const eloQuery = useDiceQuery(
    'leaderboards',
    `elo:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getEloLeaderboard(250, true, auth.token, { signal }),
    { enabled: activeTab === 'elo' },
  );

  const duosQuery = useDiceQuery(
    'duos',
    `ladder:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getDuoLadder(auth.token, 100, false, { signal }),
    { enabled: activeTab === 'duos' && Boolean(auth.token && auth.profile) },
  );

  const sinksQuery = useDiceQuery(
    'leaderboards',
    `sinks:${sinkMode}:${auth.user?.id || 'anon'}`,
    ({ signal }) => (
      sinkMode === 'sinks'
        ? diceV2Api.getSinkLeaderboard(100, auth.token, { signal })
        : diceV2Api.getSelfSinkLeaderboard(100, auth.token, { signal })
    ),
    { enabled: activeTab === 'sinks' },
  );

  const summaryQuery = useDiceQuery(
    'summary',
    `stats:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getStatsSummary(auth.token, { signal }),
    { enabled: activeTab === 'streaks' },
  );

  const filteredElo = useMemo(() => {
    const rows = eloQuery.data || [];
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) => String(row.display_name || '').toLowerCase().includes(q));
  }, [eloQuery.data, query]);

  const currentUserId = auth.user?.id;

  return (
    <div className="space-y-4">
      <div>
        <p className="dice-v2-label">Standings & Stats</p>
        <h1 className="dice-v2-display text-3xl mt-0.5">Rankings</h1>
      </div>

      <SegmentedControl
        ariaLabel="Ranking categories"
        value={activeTab}
        onChange={setTab}
        options={TABS}
      />

      {/* ELO TAB */}
      {activeTab === 'elo' && (
        <div className="space-y-3">
          <div className="relative">
            <Search
              className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'var(--dice-ink-muted)' }}
            />
            <input
              type="search"
              className="dice-v2-input"
              style={{ paddingLeft: 40 }}
              placeholder="Find a player…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          {eloQuery.error && <ErrorBanner error={eloQuery.error} onRetry={eloQuery.reload} />}
          {eloQuery.loading && !eloQuery.data ? (
            <LoadingSkeleton rows={5} />
          ) : eloQuery.error && !eloQuery.data ? null : filteredElo.length === 0 ? (
            <EmptyCard title="No players found" message="Try a different search." />
          ) : (
            <div className="dice-v2-card divide-y" style={{ borderColor: 'var(--dice-border)' }}>
              {filteredElo.map((entry) => {
                const isSelf = entry.user_id === currentUserId;
                const isAnon = String(entry.user_id || '').startsWith('anon-');
                const rankLabel = entry.rank != null
                  ? `${entry.is_tied ? 'T' : ''}${entry.rank}`
                  : '—';
                const rowContent = (
                  <div
                    className="flex items-center justify-between gap-3 px-4 py-3"
                    style={{ background: isSelf ? 'var(--dice-clay-soft)' : 'transparent' }}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className="dice-v2-mono text-xs font-bold w-8 shrink-0"
                        style={{ color: 'var(--dice-ink-muted)' }}
                      >
                        {rankLabel}
                      </span>
                      <PlayerAvatar name={entry.display_name} url={entry.avatar_url} size={34} />
                      <div className="min-w-0">
                        <p className="text-sm font-semibold truncate">
                          {entry.display_name}
                          {isSelf && (
                            <span className="ml-1.5 text-xs font-bold" style={{ color: 'var(--dice-clay)' }}>
                              You
                            </span>
                          )}
                        </p>
                        <p className="text-xs dice-v2-mono" style={{ color: 'var(--dice-ink-muted)' }}>
                          {entry.ranked_wins ?? entry.wins ?? 0}W–{entry.ranked_losses ?? entry.losses ?? 0}L
                        </p>
                      </div>
                    </div>
                    <span className="dice-v2-display text-2xl dice-v2-mono shrink-0">
                      {Math.round(entry.elo_rating)}
                    </span>
                  </div>
                );

                return isAnon ? (
                  <div key={entry.user_id}>{rowContent}</div>
                ) : (
                  <Link key={entry.user_id} to={`/dice/profile/${entry.user_id}`} className="block">
                    {rowContent}
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* DUOS TAB */}
      {activeTab === 'duos' && (
        <div className="space-y-3">
          {!auth.token || !auth.profile ? (
            <EmptyCard
              title="Sign in for Duo Ratings"
              message="Duo ladders and partner synergy are available to signed-in players."
              action={(
                <button type="button" className="dice-v2-btn dice-v2-btn-primary" onClick={() => auth.signIn()}>
                  Sign in
                </button>
              )}
            />
          ) : (
            <>
              {duosQuery.error && <ErrorBanner error={duosQuery.error} onRetry={duosQuery.reload} />}
              {duosQuery.loading && !duosQuery.data ? (
                <LoadingSkeleton rows={4} />
              ) : duosQuery.error && !duosQuery.data ? null : ((duosQuery.data?.placed || duosQuery.data?.duos || []).length === 0) ? (
                <EmptyCard
                  title="No placed duos yet"
                  message="Play 3 ranked 2v2 games with a partner to qualify on the duo ladder."
                />
              ) : (
                <div className="dice-v2-card divide-y" style={{ borderColor: 'var(--dice-border)' }}>
                  {(duosQuery.data?.placed || duosQuery.data?.duos || []).map((duo) => {
                    const names = (duo.players || []).map((p) => p.display_name).join(' & ');
                    const rankText = duo.rank != null ? `${duo.is_tied ? 'T' : ''}${duo.rank}` : '—';
                    return (
                      <div key={duo.duo_id} className="flex items-center justify-between gap-3 px-4 py-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <span className="dice-v2-mono text-xs font-bold w-8 shrink-0" style={{ color: 'var(--dice-ink-muted)' }}>
                            {rankText}
                          </span>
                          <div className="min-w-0">
                            <p className="text-sm font-semibold truncate">{names}</p>
                            <p className="text-xs dice-v2-mono" style={{ color: 'var(--dice-ink-muted)' }}>
                              {duo.wins}W–{duo.losses}L · {duo.games_played} games
                            </p>
                          </div>
                        </div>
                        <span className="dice-v2-display text-2xl dice-v2-mono shrink-0">
                          {Math.round(duo.elo_rating)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* SINKS TAB */}
      {activeTab === 'sinks' && (
        <div className="space-y-3">
          <SegmentedControl
            ariaLabel="Sink metric"
            role="radiogroup"
            value={sinkMode}
            onChange={setSinkMode}
            options={[
              { value: 'sinks', label: 'Cup Sinks' },
              { value: 'self-sinks', label: 'Self-Sinks' },
            ]}
          />

          {sinksQuery.error && <ErrorBanner error={sinksQuery.error} onRetry={sinksQuery.reload} />}
          {sinksQuery.loading && !sinksQuery.data ? (
            <LoadingSkeleton rows={4} />
          ) : sinksQuery.error && !sinksQuery.data ? null : (sinksQuery.data || []).length === 0 ? (
            <EmptyCard title="No sinks recorded yet" message="Cup sinks and self-sinks show up here." />
          ) : (
            <>
              {/* Horizontally scrollable top strip — never crushes columns on ties */}
              <div className="dice-v2-hscroll">
                {(sinksQuery.data || []).slice(0, 8).map((entry) => {
                  const count = sinkMode === 'sinks' ? entry.sinks : entry.self_sinks;
                  return (
                    <div
                      key={entry.user_id}
                      className="dice-v2-card px-3.5 py-3 flex flex-col items-center gap-1.5"
                      style={{ width: 104 }}
                    >
                      <PlayerAvatar name={entry.display_name} url={entry.avatar_url} size={36} />
                      <p className="text-xs font-semibold truncate w-full text-center">
                        {entry.display_name}
                      </p>
                      <span
                        className="dice-v2-display text-2xl dice-v2-mono"
                        style={{ color: sinkMode === 'sinks' ? 'var(--dice-sky)' : 'var(--dice-clay)' }}
                      >
                        {count}
                      </span>
                    </div>
                  );
                })}
              </div>

              <div className="dice-v2-card divide-y" style={{ borderColor: 'var(--dice-border)' }}>
                {(sinksQuery.data || []).map((entry, idx) => {
                  const count = sinkMode === 'sinks' ? entry.sinks : entry.self_sinks;
                  const isSelf = entry.user_id === currentUserId;
                  return (
                    <div
                      key={entry.user_id}
                      className="flex items-center justify-between gap-3 px-4 py-3"
                      style={{ background: isSelf ? 'var(--dice-clay-soft)' : 'transparent' }}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="dice-v2-mono text-xs font-bold w-8 shrink-0" style={{ color: 'var(--dice-ink-muted)' }}>
                          {entry.rank != null ? `${entry.is_tied ? 'T' : ''}${entry.rank}` : idx + 1}
                        </span>
                        <PlayerAvatar name={entry.display_name} url={entry.avatar_url} size={32} />
                        <span className="text-sm font-semibold truncate">{entry.display_name}</span>
                      </div>
                      <span className="dice-v2-display text-2xl dice-v2-mono shrink-0">{count}</span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {/* STREAKS & RECORDED PLAY TAB (Server-derived summary — zero getAllGames!) */}
      {activeTab === 'streaks' && (
        <div className="space-y-4">
          {summaryQuery.error && <ErrorBanner error={summaryQuery.error} onRetry={summaryQuery.reload} />}
          {summaryQuery.loading && !summaryQuery.data ? (
            <LoadingSkeleton rows={4} />
          ) : summaryQuery.error && !summaryQuery.data ? null : (
            <>
              <section className="space-y-2">
                <h2 className="dice-v2-label flex items-center gap-1.5">
                  <Flame className="w-3.5 h-3.5" style={{ color: 'var(--dice-clay)' }} />
                  Active Win Streaks
                </h2>
                {(summaryQuery.data?.active_streaks || []).length === 0 ? (
                  <EmptyCard title="No active streaks" message="Win 2+ ranked games in a row to start a streak." />
                ) : (
                  <div className="dice-v2-card divide-y" style={{ borderColor: 'var(--dice-border)' }}>
                    {(summaryQuery.data?.active_streaks || []).map((row) => (
                      <div key={row.user_id} className="flex items-center justify-between gap-3 px-4 py-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <PlayerAvatar name={row.display_name} url={row.avatar_url} size={32} />
                          <div className="min-w-0">
                            <p className="text-sm font-semibold truncate">{row.display_name}</p>
                            <p className="text-xs" style={{ color: 'var(--dice-ink-muted)' }}>
                              Best: {row.best_streak}W
                            </p>
                          </div>
                        </div>
                        <span
                          className="dice-v2-display text-2xl dice-v2-mono px-2.5 py-0.5 rounded-lg"
                          style={{ background: 'var(--dice-clay-soft)', color: 'var(--dice-clay)' }}
                        >
                          {row.current_streak}W
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {(summaryQuery.data?.recorded_leaders || []).length > 0 && (
                <section className="space-y-2">
                  <h2 className="dice-v2-label">Live-Tracked Leaders</h2>
                  <div className="dice-v2-card divide-y" style={{ borderColor: 'var(--dice-border)' }}>
                    {(summaryQuery.data?.recorded_leaders || []).slice(0, 12).map((row) => (
                      <div key={row.user_id} className="flex items-center justify-between gap-3 px-4 py-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <PlayerAvatar name={row.display_name} url={row.avatar_url} size={32} />
                          <div className="min-w-0">
                            <p className="text-sm font-semibold truncate">{row.display_name}</p>
                            <p className="text-xs dice-v2-mono" style={{ color: 'var(--dice-ink-muted)' }}>
                              {row.throws} throws · {row.table_hit_rate}% table
                            </p>
                          </div>
                        </div>
                        <span className="dice-v2-display text-xl dice-v2-mono shrink-0">
                          {row.points} pts
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
