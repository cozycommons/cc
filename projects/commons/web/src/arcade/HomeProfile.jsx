import React, {useEffect, useMemo, useState} from 'react';
import {Link} from 'react-router-dom';
import {Award, ChevronRight} from 'lucide-react';
import PlayerAvatar from '../dice/components/PlayerAvatar.jsx';
import {otherName} from './ArcadeName.jsx';
import {SignInLink} from './ArcadeSignIn.jsx';
import PlayerCharacter from './PlayerCharacter.jsx';
import {clock} from './RunHistory';
import {fetchCached, getCached, isCompleteProfile, prefetchCached, prefetchProfilePage} from './profile/profileCache.js';

const MAX_LEVELS = 2;
const PLAYER_TTL_MS = 45_000;
const PACKAGE_TTL_MS = 5 * 60_000;

function highlights(player, ranks) {
  const levels = (player?.games || [])
    .map(game => ({name: game.name, rank: game.rank || ranks?.[game.id], at: Date.parse(game.last_played_at) || 0}))
    .filter(game => game.rank)
    .sort((a, b) => b.at - a.at || (b.rank.prestige || 0) - (a.rank.prestige || 0) || b.rank.level - a.rank.level)
    .slice(0, MAX_LEVELS)
    .map(({name, rank}) => [name, `${rank.prestige > 0 ? `Prestige ${rank.prestige}, level` : 'Level'} ${rank.level}`]);
  const sprint = player?.tetris?.standings?.sprint?.best_time_ms;
  return sprint == null ? levels : [...levels, ['Tetris Sprint', clock(sprint)]];
}

export default function HomeProfile({request, signedIn, identity, ranks}) {
  const userId = identity?.user_id;
  const [player, setPlayer] = useState(() => (signedIn ? getCached(userId, 'player:me') ?? null : null));
  useEffect(() => {
    if (!signedIn) {setPlayer(null); return undefined;}
    const cached = getCached(userId, 'player:me');
    if (cached !== undefined && isCompleteProfile(cached)) {
      setPlayer(cached);
      return undefined;
    }
    let live = true;
    fetchCached(userId, 'player:me', () => request('player'), PLAYER_TTL_MS, isCompleteProfile)
      .then(next => {if (live) setPlayer(next);})
      .catch(() => {});
    return () => {live = false;};
  }, [request, signedIn, userId]);

  const best = useMemo(() => highlights(player, ranks), [player, ranks]);

  if (!signedIn) return <section className="home-profile" data-banner="starfall" aria-label="Your arcade profile">
    <div>
      <strong>Keep your levels and best scores</strong>
      <span>Sign in for an arcade profile with your recent matches, and to play with friends.</span>
    </div>
    <SignInLink className="home-play">Sign in</SignInLink>
  </section>;

  const name = player?.name || identity?.display_name || 'Your profile';
  const realName = otherName(identity?.display_name, name);
  const banner = player?.card?.banner || 'starfall';
  const bio = player?.card?.bio?.trim();
  const medalCount = Array.isArray(player?.medals)
    ? player.medals.filter(medal => medal?.earned !== false).length
    : 0;

  function warmProfile() {
    prefetchProfilePage();
    if (userId) {
      prefetchCached(userId, 'package', () => request('package'), PACKAGE_TTL_MS);
    }
  }

  return <section className="home-profile" data-banner={banner} aria-label="Your arcade profile">
    <span className="home-profile-avatar">
      <PlayerCharacter url={player?.character_url} size={56}>
        <PlayerAvatar profile={{...identity, display_name: name}} size={56} linkToProfile={false} />
      </PlayerCharacter>
    </span>
    <div>
      <span className="home-profile-head">
        <strong>{name}{realName && <small>{realName}</small>}</strong>
        {medalCount > 0 && <span className="home-profile-medals">
          <Award size={13} aria-hidden="true" />
          {medalCount} {medalCount === 1 ? 'medal' : 'medals'}
        </span>}
      </span>
      {bio && <p className="home-profile-bio">{bio}</p>}
      {best.length > 0 ? <ul>{best.map(([game, value]) => <li key={game}>{game} <b>{value}</b></li>)}</ul>
        : <span>Levels, best scores and recent matches from every game</span>}
    </div>
    <Link className="home-profile-link" to="/arcade/profile" onMouseEnter={warmProfile} onFocus={warmProfile}>
      <span>View profile</span><ChevronRight size={16} aria-hidden="true" />
    </Link>
  </section>;
}
