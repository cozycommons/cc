import {memo, useEffect, useState} from 'react';
import {Link} from 'react-router-dom';
import {ArrowLeft, Swords} from 'lucide-react';
import PlayerCharacter from '../PlayerCharacter.jsx';

function StripAvatar({player, avatarBase}) {
  const [pixelMissing, setPixelMissing] = useState(false);
  useEffect(() => {
    setPixelMissing(false);
  }, [avatarBase, player?.avatar]);
  const initial = (player?.name || player?.username || '?').trim().charAt(0).toUpperCase() || '?';
  const fallback = avatarBase && player?.avatar && !pixelMissing
    ? <img
      className="profile-strip-pixel"
      src={avatarBase + player.avatar}
      alt=""
      width={28}
      height={28}
      loading="lazy"
      decoding="async"
      onError={() => setPixelMissing(true)}
    />
    : <span className="profile-strip-initial" aria-hidden="true">{initial}</span>;

  return <span className="profile-strip-avatar">
    <PlayerCharacter url={player?.character_url} size={28}>
      {fallback}
    </PlayerCharacter>
  </span>;
}

export const PlayersStrip = memo(function PlayersStrip({players, currentHandle, isMe, avatarBase, onPrefetchPeer}) {
  if (!Array.isArray(players) || players.length <= 1) return null;

  const meEntry = players.find(entry => entry.is_me) || null;
  const others = players.filter(entry => !entry.is_me && (entry.username || entry.handle));
  if (others.length === 0) return null;

  const activeHandle = (currentHandle || '').toLowerCase();
  const meGames = meEntry?.games_played ?? meEntry?.active_games ?? meEntry?.games_count ?? 0;

  return <nav className="profile-players" aria-label="Arcade players">
    <Link
      className="profile-player-chip"
      to="/arcade/profile"
      aria-current={isMe ? 'page' : undefined}
      onMouseEnter={() => onPrefetchPeer?.(null)}
      onFocus={() => onPrefetchPeer?.(null)}
    >
      {meEntry && <StripAvatar player={meEntry} avatarBase={avatarBase} />}
      <span className="profile-player-name">Your profile</span>
      {meGames > 0 && <span className="profile-player-count">{meGames} {meGames === 1 ? 'game' : 'games'}</span>}
    </Link>
    {others.map(entry => {
      const handle = entry.username || entry.handle;
      const selected = !isMe && activeHandle === handle.toLowerCase();
      const gamesCount = entry.games_played ?? entry.active_games ?? entry.games_count ?? 0;
      return <Link
        key={handle}
        className="profile-player-chip"
        to={`/arcade/profile/${encodeURIComponent(handle)}`}
        aria-current={selected ? 'page' : undefined}
        onMouseEnter={() => onPrefetchPeer?.(handle)}
        onFocus={() => onPrefetchPeer?.(handle)}
      >
        <StripAvatar player={entry} avatarBase={avatarBase} />
        <span className="profile-player-name">{entry.name || handle}</span>
        {gamesCount > 0 && <span className="profile-player-count">{gamesCount} {gamesCount === 1 ? 'game' : 'games'}</span>}
      </Link>;
    })}
  </nav>;
});

export const VsMeBanner = memo(function VsMeBanner({player}) {
  if (!player || player.is_me !== false) return null;
  const h2h = player.vs_me?.tetris_h2h || null;
  const wins = h2h ? (h2h.my_wins ?? h2h.wins ?? 0) : 0;
  const losses = h2h ? (h2h.their_wins ?? h2h.losses ?? 0) : 0;
  const draws = h2h ? (h2h.draws ?? 0) : 0;

  return <div className="profile-vs-banner" role="region" aria-label="Player comparison">
    <Link className="profile-back-link" to="/arcade/profile">
      <ArrowLeft size={16} aria-hidden="true" />
      <span>Back to your profile</span>
    </Link>
    {h2h && (wins > 0 || losses > 0 || draws > 0) && <span className="profile-h2h-pill">
      <Swords size={15} aria-hidden="true" />
      <span>Head-to-head: <strong>{wins}–{losses}{draws > 0 ? `–${draws}` : ''}</strong></span>
    </span>}
  </div>;
});

export default PlayersStrip;
