import React, {useEffect, useState} from 'react';
import {Link} from 'react-router-dom';
import {ChevronRight} from 'lucide-react';
import PlayerAvatar from '../dice/components/PlayerAvatar.jsx';
import {otherName} from './ArcadeName.jsx';
import {SignInLink} from './ArcadeSignIn.jsx';
import PlayerCharacter from './PlayerCharacter.jsx';
import {clock} from './RunHistory';

const MAX_LEVELS = 2;

function highlights(player, ranks) {
  const levels = (player?.games || [])
    .map(game => ({name: game.name, rank: game.rank || ranks[game.id], at: Date.parse(game.last_played_at) || 0}))
    .filter(game => game.rank)
    .sort((a, b) => b.at - a.at || (b.rank.prestige || 0) - (a.rank.prestige || 0) || b.rank.level - a.rank.level)
    .slice(0, MAX_LEVELS)
    .map(({name, rank}) => [name, `${rank.prestige > 0 ? `Prestige ${rank.prestige}, level` : 'Level'} ${rank.level}`]);
  const sprint = player?.tetris?.standings?.sprint?.best_time_ms;
  return sprint == null ? levels : [...levels, ['Tetris Sprint', clock(sprint)]];
}

export default function HomeProfile({request, signedIn, identity, ranks}) {
  const [player, setPlayer] = useState(null);
  useEffect(() => {
    if (!signedIn) {setPlayer(null); return undefined;}
    let live = true;
    request('player').then(next => {if (live) setPlayer(next);}).catch(() => {});
    return () => {live = false;};
  }, [request, signedIn]);

  if (!signedIn) return <section className="home-profile" aria-label="Your arcade profile">
    <div>
      <strong>Keep your levels and best scores</strong>
      <span>Sign in for an arcade profile with your recent matches, and to play with friends.</span>
    </div>
    <SignInLink className="home-play">Sign in</SignInLink>
  </section>;

  const name = player?.name || identity?.display_name || 'Your profile';
  const realName = otherName(identity?.display_name, name);
  const best = highlights(player, ranks);
  return <section className="home-profile" aria-label="Your arcade profile">
    <PlayerCharacter url={player?.character_url} size={48}>
      <PlayerAvatar profile={{...identity, display_name: name}} size={48} linkToProfile={false} />
    </PlayerCharacter>
    <div>
      <strong>{name}{realName && <small>{realName}</small>}</strong>
      {best.length > 0 ? <ul>{best.map(([game, value]) => <li key={game}>{game} <b>{value}</b></li>)}</ul>
        : <span>Levels, best scores and recent matches from every game</span>}
    </div>
    <Link className="home-profile-link" to="/arcade/profile"><span>View profile</span><ChevronRight size={16} aria-hidden="true" /></Link>
  </section>;
}
