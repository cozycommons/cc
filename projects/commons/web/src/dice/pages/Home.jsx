import { useDuoLadder } from '../useDuoLadder.js';
import { isTiedDuo } from '../duoRanks.js';
import DuoLoadError from '../components/DuoLoadError.jsx';
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { diceApi } from '../api.js';
import { useDiceResource } from '../resourceCache.js';
import { ALL_GAMES_KEY, loadAllGames } from '../resources.js';
import GameRow from '../components/GameRow.jsx';
import LeaderboardRow from '../components/LeaderboardRow.jsx';
import TournamentRow from '../components/TournamentRow.jsx';
import PhotoGallery from '../components/PhotoGallery.jsx';
import PlayerAvatar from '../components/PlayerAvatar.jsx';
import SinkLeadersChart from '../components/SinkLeadersChart.jsx';
import { leaderboardPreview, rankLeaderboard } from '../leaderboard.js';
import LoadingRows from '../components/LoadingRows.jsx';
import { pipPositions } from '../playerIdentity.js';

function SectionHeader({ label, viewAllTo }) {
  return (
    <div className="flex items-center justify-between mb-3">
      <p className="jk-label">{label}</p>
      {viewAllTo && (
        <Link to={viewAllTo} style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)' }}>
          View all →
        </Link>
      )}
    </div>
  );
}

// Most dashboard previews show five rows before linking to their full page.
const PREVIEW_LIMIT = 5;
const LEADERBOARD_LIMIT = 500;
const HOME_MATCH_LIMIT = 3;
function hasMore(list) {
  return Array.isArray(list) && list.length >= PREVIEW_LIMIT;
}

function splitTournaments(tournaments, now = Date.now()) {
  const valid = (tournaments || []).filter((tournament) => Number.isFinite(Date.parse(tournament.starts_at)));
  return {
    upcoming: valid
      .filter((tournament) => Date.parse(tournament.starts_at) >= now)
      .sort((left, right) => Date.parse(left.starts_at) - Date.parse(right.starts_at)),
    past: valid
      .filter((tournament) => Date.parse(tournament.starts_at) < now)
      .sort((left, right) => Date.parse(right.starts_at) - Date.parse(left.starts_at)),
  };
}

function matchStory(game) {
  const players = game.players || [];
  const sinks = players.reduce((total, player) => total + (player.sinks || 0), 0);
  const selfSinks = players.reduce((total, player) => total + (player.self_sinks || 0), 0);
  const facts = [];
  if (sinks > 0) facts.push(`${sinks} sink${sinks === 1 ? '' : 's'}`);
  if (selfSinks > 0) facts.push(`${selfSinks} self-sink${selfSinks === 1 ? '' : 's'}`);
  return facts.join(' · ') || null;
}

function calculateStreaks(games) {
  const byPlayer = new Map();
  [...(games || [])]
    .filter((game) => game.ranked && !game.duo_only && (game.winner_team === 1 || game.winner_team === 2))
    .sort((left, right) => new Date(left.played_at) - new Date(right.played_at))
    .forEach((game) => {
    (game.players || []).forEach((player) => {
      const record = byPlayer.get(player.user_id) || { user_id: player.user_id, display_name: player.display_name, avatar_url: player.avatar_url, current: 0, best: 0, latest: null, current_game_ids: [], best_game_ids: [] };
      const won = game.winner_team === player.team;
      record.latest = won;
      if (won) {
        record.current += 1;
        record.current_game_ids = [...record.current_game_ids, game.id];
        record.best = Math.max(record.best, record.current);
        if (record.current > record.best_game_ids.length) record.best_game_ids = [...record.current_game_ids];
      } else {
        record.current = 0;
        record.current_game_ids = [];
      }
      byPlayer.set(player.user_id, record);
    });
    });
  return [...byPlayer.values()]
    .map((record) => ({ ...record, current: record.latest ? record.current : 0 }))
    .filter((record) => record.current > 1 || record.best > 1)
    .sort((left, right) => right.current - left.current || right.best - left.best);
}

function rankedStreakGames(games, gameIds) {
  const wanted = new Set(gameIds || []);
  return [...(games || [])]
    .filter((game) => wanted.has(game.id))
    .sort((left, right) => new Date(left.played_at) - new Date(right.played_at));
}

function livePlayerLabel(game, playerId) {
  return game.player_names?.[playerId] || String(playerId || '').split('-')[0];
}

function livePlayerProfile(game, playerId) {
  return { user_id: playerId, display_name: livePlayerLabel(game, playerId), avatar_url: game.player_avatars?.[playerId], ...game.player_stats?.[playerId] };
}

function liveProbability(game, left, right, prediction) {
  if (prediction?.status === 'available' && prediction.match_version === game.version) {
    return { left: prediction.team1_win_probability, right: prediction.team2_win_probability, source: prediction.pregame_source };
  }
  const average = (team) => {
    const ratings = game.teams[team].map((id) => game.player_stats?.[id]?.elo_rating).filter(Number.isFinite);
    return ratings.length ? ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length : 1500;
  };
  const leftRating = average(left);
  const rightRating = average(right);
  const leftProbability = 1 / (1 + (10 ** ((rightRating - leftRating) / 400)));
  return { left: leftProbability, right: 1 - leftProbability, source: 'elo_prior' };
}

function formatLiveDuration(createdAt, now) {
  const started = Date.parse(createdAt);
  if (!Number.isFinite(started)) return '0:00';
  const elapsed = Math.max(0, Math.floor((now - started) / 1000));
  const minutes = Math.floor(elapsed / 60);
  const seconds = String(elapsed % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

function LiveGameRow({ game, userId, prediction }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const [left, right] = game.team_order;
  const joined = game.referees?.some((referee) => referee.user_id === userId && !referee.left_at);
  const teamLabel = (team) => game.teams[team].map((playerId) => livePlayerLabel(game, playerId)).join(' + ');
  const teamStats = (team) => {
    const profiles = game.teams[team].map((playerId) => game.player_stats?.[playerId]).filter(Boolean);
    const ratings = profiles.map((profile) => profile.elo_rating).filter(Number.isFinite);
    const parts = [];
    if (ratings.length) parts.push(`${Math.round(ratings.reduce((total, rating) => total + rating, 0) / ratings.length)} ELO`);
    if (profiles.length) parts.push(`${profiles.reduce((total, profile) => total + (profile.sinks || 0), 0)} sinks`);
    return parts.join(' · ') || 'Stats pending';
  };
  const leftStats = teamStats(left);
  const rightStats = teamStats(right);
  const probability = liveProbability(game, left, right, prediction);

  return (
    <Link
      to={`/dice/live/${game.id}`}
      className="jk-row block px-4 py-4"
      style={{ borderBottom: '1px solid var(--border-subtle)' }}
    >
      <div className="flex items-center justify-between gap-3 mb-2">
        <span className="jk-label" style={{ color: 'var(--state-danger)', fontSize: 10 }}>● Live · {formatLiveDuration(game.created_at, now)}</span>
        <span className="jk-label" style={{ fontSize: 10 }}>{joined ? 'Refereeing' : 'Open game'}</span>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3">
        <div className="flex items-center gap-1.5 min-w-0">
          <div className="flex -space-x-2 shrink-0">{game.teams[left].map((playerId) => <PlayerAvatar key={playerId} profile={livePlayerProfile(game, playerId)} size={28} linkToProfile={false} />)}</div>
          <div className="min-w-0"><p className="font-semibold text-sm min-w-0 break-words">{teamLabel(left)}</p><p className="jk-label mt-0.5" style={{ fontSize: 9 }}>{leftStats}</p></div>
        </div>
        <p className="jk-display text-4xl tabular-nums">{game.score[0]}–{game.score[1]}</p>
        <div className="flex items-center justify-end gap-1.5 min-w-0">
          <div className="min-w-0"><p className="font-semibold text-sm text-right min-w-0 break-words">{teamLabel(right)}</p><p className="jk-label mt-0.5 text-right" style={{ fontSize: 9 }}>{rightStats}</p></div>
          <div className="flex -space-x-2 shrink-0">{game.teams[right].map((playerId) => <PlayerAvatar key={playerId} profile={livePlayerProfile(game, playerId)} size={28} linkToProfile={false} />)}</div>
        </div>
      </div>
      <div className="mt-3" aria-label={`Live probability ${Math.round(probability.left * 100)} percent to ${Math.round(probability.right * 100)} percent`}>
        <div className="flex justify-between jk-label" style={{ fontSize: 9 }}><span>{Math.round(probability.left * 100)}%</span><span>{Math.round(probability.right * 100)}%</span></div>
        <div className="jk-live-odds-track mt-1"><div className="jk-live-odds-left" style={{ width: `${Math.round(probability.left * 100)}%` }} /><div className="jk-live-odds-right" /></div>
        <p className="jk-label mt-1" style={{ fontSize: 8 }}>{probability.source === 'elo_snapshot' ? 'Live probability · ELO snapshot' : 'Live probability · ELO prior'}</p>
      </div>
    </Link>
  );
}

function LiveHomeSection({ auth, games, predictions }) {
  return (
    <section className="mb-10" aria-labelledby="live-home-heading">
      <div id="live-home-heading">
        <SectionHeader label="// LIVE GAMES" viewAllTo="/dice/live" />
      </div>
      <div className="jk-card overflow-hidden">
        {games?.map((game) => <LiveGameRow key={game.id} game={game} userId={auth.user?.id} prediction={predictions?.[game.id]} />)}
      </div>
    </section>
  );
}

function EloSection({ entries, currentUserId }) {
  const ranked = rankLeaderboard(entries, 'elo_rating', { provisionalKey: 'is_provisional' });
  const preview = leaderboardPreview(ranked, currentUserId);
  return (
    <section className="mb-10">
      <SectionHeader label="// ELO STANDINGS" viewAllTo="/dice/leaderboard/elo" />
      <div className="jk-card overflow-hidden">
        {entries === null && <LoadingRows />}
        {entries?.length === 0 && <p className="p-4 text-sm" style={{ color: 'var(--text-tertiary)' }}>No standings yet.</p>}
        {preview.leaders.map((profile) => (
          <LeaderboardRow key={profile.user_id} rank={profile.rank} profile={profile} value={profile.elo_rating} valueLabel="ELO" unranked={profile.is_provisional} tied={profile.tied} isCurrentUser={profile.user_id === currentUserId} />
        ))}
        {preview.current && <LeaderboardRow rank={preview.current.rank} profile={preview.current} value={preview.current.elo_rating} valueLabel="ELO" unranked={preview.current.is_provisional} tied={preview.current.tied} isCurrentUser />}
      </div>
      <Link to="/dice/elo-explained" style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-tertiary)' }} className="inline-block mt-2">
        How does ELO work? →
      </Link>
    </section>
  );
}

function DuoHomeSection({ ladder, error, retry, loading }) {
  const duos = ladder?.ranked?.filter((duo) => duo.homepage_eligible) || [];
  if (!duos.length && !error && !loading) return null;
  return (
    <section className="mb-10">
      <SectionHeader label="// TOP DUOS" viewAllTo="/dice/stats?view=duos" />
      {error ? <DuoLoadError onRetry={retry} /> : loading ? <div className="jk-card px-3 py-3 text-sm" style={{ color: 'var(--text-secondary)' }}>Loading duos…</div> : <div className="jk-card overflow-hidden">
        {duos.map((duo, index) => (
          <Link key={duo.duo_id} to={`/dice/stats/duos/${encodeURIComponent(duo.duo_id)}`} className="jk-row flex items-center gap-3 px-3 py-2.5" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
            <span className="jk-label w-5 shrink-0 text-center">
              <span aria-hidden="true">{isTiedDuo(duos, duo) ? 'T' : ''}{duo.rank ?? index + 1}</span>
              <span className="sr-only">{`${isTiedDuo(duos, duo) ? 'Tied rank' : 'Rank'} ${duo.rank ?? index + 1}`}</span>
            </span>
            <div className="flex -space-x-2 shrink-0">{duo.members.map((member) => <PlayerAvatar key={member.user_id} profile={member} size={30} linkToProfile={false} />)}</div>
            <div className="min-w-0 flex-1"><p className="text-sm font-semibold truncate">{duo.members.map((member) => member.display_name).join(' + ')}</p><p className="jk-label mt-0.5" style={{ fontSize: 9 }}>{duo.wins}–{duo.losses} · {duo.games} games</p></div>
            <span className="jk-display text-lg tabular-nums">{duo.elo}</span>
          </Link>
        ))}
      </div>}
    </section>
  );
}

function SinkLeadersSection({ sinks, selfSinks, currentUserId }) {
  return (
    <section className="mb-10">
      <SectionHeader label="// SINK LEADERS" />
      <SinkLeadersChart sinks={sinks} selfSinks={selfSinks} currentUserId={currentUserId} />
    </section>
  );
}

function StreakDice({ count }) {
  const shown = Math.min(count, 6);
  const overflow = count - shown;
  return (
    <span className="jk-home-streak-dice" aria-hidden="true">
      {Array.from({ length: shown }, (_, index) => {
        const face = index + 1;
        return (
          <svg key={face} className="jk-home-streak-die" viewBox="0 0 24 24" width="16" height="16">
            {(pipPositions[face] || pipPositions[1]).map(([cx, cy]) => (
              <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2.2" />
            ))}
          </svg>
        );
      })}
      {overflow > 0 && <span className="jk-home-streak-more">+{overflow}</span>}
    </span>
  );
}

function CurrentStreaksSection({ games, limit = 3, viewAllTo = '/dice/stats?view=streaks' }) {
  const streaks = calculateStreaks(games);
  const current = streaks.filter((record) => record.current > 1).slice(0, limit);
  if (current.length === 0) return null;
  const longest = current[0].current;

  return (
    <section className="mb-10">
      <SectionHeader label="// RANKED STREAKS" viewAllTo={viewAllTo} />
      <div className="jk-home-streaks">
        {current.map((record) => (
          <Link
            key={record.user_id}
            to={`/dice/stats/streaks/${encodeURIComponent(record.user_id)}`}
            className="jk-home-streak"
            aria-label={`${record.display_name}, ${record.current} ranked wins in a row`}
          >
            <PlayerAvatar profile={record} size={40} linkToProfile={false} />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold">{record.display_name}</span>
              <StreakDice count={record.current} />
            </span>
            <strong className="jk-display tabular-nums shrink-0">{record.current}</strong>
            <span className="jk-home-streak-track" aria-hidden="true">
              <span style={{ width: `${(record.current / longest) * 100}%` }} />
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}

function HistoricalRecordsSection({ games }) {
  const streaks = calculateStreaks(games);
  if (streaks.length === 0) return null;
  const best = [...streaks].sort((left, right) => right.best - left.best || right.current - left.current).slice(0, 3);

  return (
    <section className="mb-10">
      <SectionHeader label="// RECORDS" />
      <div className="jk-card overflow-hidden">
          <p className="jk-label px-3 pt-3" style={{ fontSize: 10 }}>BEST RUNS</p>
          {best.map((record) => (
            <Link key={record.user_id} to={`/dice/stats/streaks/${encodeURIComponent(record.user_id)}`} className="flex items-center justify-between gap-2 px-3 py-2" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
              <span className="truncate text-sm font-medium">{record.display_name}</span>
              <span className="jk-display text-lg tabular-nums">{record.best}W</span>
            </Link>
          ))}
      </div>
    </section>
  );
}

function TournamentHighlights({ tournaments }) {
  const { upcoming, past } = splitTournaments(tournaments);
  const nextTournament = upcoming[0];
  const recentTournament = past[0];
  const champions = recentTournament?.bracket?.champion || [];
  const playedBracketGames = recentTournament ? ['semi1', 'semi2', 'final']
    .map((round) => recentTournament.bracket?.[round]?.game)
    .filter(Boolean).length : 0;

  return (
    <section className="mb-10">
      <SectionHeader label="// TOURNAMENTS" viewAllTo="/dice/tournaments" />
      <div className={`grid grid-cols-1 ${nextTournament && champions.length > 0 ? 'sm:grid-cols-2' : ''} gap-3`}>
        {nextTournament && (
          <div className="jk-card overflow-hidden">
            <p className="jk-label px-3 pt-3" style={{ fontSize: 10 }}>NEXT UP</p>
            <TournamentRow tournament={nextTournament} />
          </div>
        )}
        {recentTournament && champions.length > 0 ? (
          <Link to={`/dice/tournament/${recentTournament.id}`} className="jk-card block overflow-hidden">
            <p className="jk-label px-3 pt-3" style={{ fontSize: 10 }}>LATEST CHAMPIONS</p>
            <div className="px-3 py-2.5">
              <div className="flex items-center gap-2">
                <span aria-hidden="true" style={{ fontSize: 22 }}>🏆</span>
                <div className="flex -space-x-2 shrink-0">
                  {champions.map((player) => <PlayerAvatar key={player.user_id} profile={player} size={30} linkToProfile={false} />)}
                </div>
                <p className="text-sm font-semibold truncate">{champions.map((player) => player.display_name).join(' + ')}</p>
              </div>
              <p className="jk-label mt-2 truncate" style={{ fontSize: 10 }}>{recentTournament.name} · {Math.max(recentTournament.completed_games?.length || 0, playedBracketGames)} games · 2-round bracket</p>
            </div>
          </Link>
        ) : (
          <Link to="/dice/tournaments" className="jk-card block p-4 text-sm" style={{ color: 'var(--text-secondary)' }}>
            Browse tournament history →
          </Link>
        )}
      </div>
    </section>
  );
}

export { calculateStreaks, rankedStreakGames, HistoricalRecordsSection, CurrentStreaksSection, matchStory, splitTournaments };

function ReleasedHome({ auth }) {
  const [liveGames, setLiveGames] = useState(null);
  const { ladder: duoLadder, error: duoError, retry: retryDuos } = useDuoLadder(auth, 3, true);
  const [livePredictions, setLivePredictions] = useState({});
  const signedIn = Boolean(auth?.token && auth?.profile);
  const currentUserId = auth?.profile?.user_id || auth?.user?.id;
  const [games] = useDiceResource(ALL_GAMES_KEY, loadAllGames, { fallback: [] });
  const [elo] = useDiceResource(`elo:${LEADERBOARD_LIMIT}:provisional`, () => diceApi.getEloLeaderboard(LEADERBOARD_LIMIT, true), { fallback: [] });
  const [sinks] = useDiceResource(`sinks:${LEADERBOARD_LIMIT}:all`, () => diceApi.getSinkLeaderboard(LEADERBOARD_LIMIT, false), { fallback: [] });
  const [selfSinks] = useDiceResource(`self-sinks:${LEADERBOARD_LIMIT}:all`, () => diceApi.getSelfSinkLeaderboard(LEADERBOARD_LIMIT, false), { fallback: [] });
  // Organizers see tournaments with real names, so the viewer is part of the key.
  const [tournaments] = useDiceResource(`tournaments:20:${currentUserId || 'anonymous'}`, () => diceApi.getTournaments(20, auth?.token), { fallback: [] });

  useEffect(() => {
    if (!signedIn) {
      setLiveGames(null);
      return undefined;
    }
    const loadLiveGames = () => {
      diceApi.getLiveGames(auth.token).then(setLiveGames).catch(() => setLiveGames((current) => current || []));
    };
    loadLiveGames();
    const timer = window.setInterval(loadLiveGames, 15000);
    return () => window.clearInterval(timer);
  }, [auth?.token, signedIn]);

  useEffect(() => {
    if (!signedIn || !liveGames?.length) {
      setLivePredictions({});
      return;
    }
    Promise.all(liveGames.map(async (game) => [game.id, await diceApi.getLivePrediction(auth.token, game.id).catch(() => null)]))
      .then((entries) => setLivePredictions(Object.fromEntries(entries)));
  }, [auth?.token, signedIn, liveGames]);

  const hasLiveGames = Array.isArray(liveGames) && liveGames.length > 0;
  const liveSection = signedIn && hasLiveGames
    ? <LiveHomeSection auth={auth} games={liveGames} predictions={livePredictions} />
    : null;
  const matchesSection = <section className="mb-10">
        <SectionHeader label="// RECENT MATCHES" viewAllTo={hasMore(games) ? '/dice/history' : null} />
        <div className="jk-card overflow-hidden">
          {games === null && <LoadingRows />}
          {games?.length === 0 && (
            <p className="p-4 text-sm" style={{ color: 'var(--text-tertiary)' }}>No matches logged yet.</p>
          )}
          {games?.slice(0, HOME_MATCH_LIMIT).map((game) => <GameRow key={game.id} game={game} story={matchStory(game)} />)}
        </div>
      </section>;
  const streaksSection = <CurrentStreaksSection games={games} />;
  const eloSection = <EloSection entries={elo} currentUserId={currentUserId} />;
  const duoSection = <DuoHomeSection ladder={duoLadder} error={duoError} retry={retryDuos} loading={signedIn && !duoLadder && !duoError} />;
  const tournamentSection = tournaments === null ? (
        <section className="mb-10"><SectionHeader label="// TOURNAMENTS" viewAllTo="/dice/tournaments" /><div className="jk-card overflow-hidden"><LoadingRows rows={2} /></div></section>
      ) : <TournamentHighlights tournaments={tournaments} />;
  const sinksSection = <SinkLeadersSection sinks={sinks} selfSinks={selfSinks} currentUserId={currentUserId} />;
  const photosSection = <section>
        <SectionHeader label="// PHOTOS" />
        <PhotoGallery />
      </section>;
  const sections = [liveSection, matchesSection, streaksSection, eloSection, duoSection, tournamentSection, sinksSection, photosSection];

  return (
    <div className="jk-home max-w-2xl mx-auto px-4 sm:px-6 py-8">
      {sections.map((section, index) => section && <React.Fragment key={index}>{section}</React.Fragment>)}
    </div>
  );
}

// Public sections do not depend on who is signed in, so Home renders (and
// starts its requests) while auth is still resolving instead of waiting on it.
export default function Home({ auth }) {
  return <ReleasedHome auth={auth} />;
}
