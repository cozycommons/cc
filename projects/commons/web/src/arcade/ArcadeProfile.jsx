import React, {useCallback, useEffect, useState} from 'react';
import {Link, useParams} from 'react-router-dom';
import {Moon, Sun} from 'lucide-react';
import {useCommonsIdentity} from '../components/commonsIdentity.js';
import {useSupabase} from '../contexts/SupabaseContext';
import ArcadeSubNav from './ArcadeSubNav';
import PortalLogo from './PortalLogo';
import {ArcadeAccount, SignInGate} from './ArcadeSignIn.jsx';
import {THEME_KEY, savedArcadeTheme} from './ArcadeSkeleton';
import {useArcadeRequest, usePageTitle} from './codLobby.jsx';
import {useArcadeCovers} from './guestCatalog';
import {playerBase} from './playerOrigin';
import {SAVED_RANKS} from './savedRanks';
import {useArcadeSession} from './useArcadeSession.js';
import {buildFormPips, buildGameCards, buildMatchLines, computeCareer, pickSpotlight} from './profile/profileData.js';
import {PlayersStrip, VsMeBanner} from './profile/PlayersStrip.jsx';
import {PassportHero} from './profile/PassportHero.jsx';
import {GameDossiers} from './profile/GameDossiers.jsx';
import {HandheldsSection, WorldsSection} from './profile/HandheldsAndWorlds.jsx';
import {RecentActivity} from './profile/RecentActivity.jsx';
import './arcade.css';
import './arcade-profile.css';

function ProfileView({
  player,
  ranks,
  roster,
  handle,
  covers,
  avatarBase,
  avatars,
  request,
  onUpdated,
}) {
  const {profile} = useCommonsIdentity();
  const isMe = player?.is_me !== false;
  const cards = buildGameCards(player, isMe ? ranks : {});
  const played = cards.filter(card => card.played);
  const unplayed = cards.filter(card => !card.played);
  const showcaseId = player?.card?.showcase ?? player?.card?.showcase_game ?? '';
  const spotlight = pickSpotlight(played, showcaseId);
  const career = computeCareer(player, played, isMe ? ranks : {});
  const lines = buildMatchLines(player);
  const formPips = buildFormPips(lines, 10);

  const hasHandhelds = (player?.handhelds?.games?.length || 0) > 0;
  const hasWorlds = Boolean(
    player?.worlds?.minecraft?.linked
    || (isMe && (player?.worlds?.has_character_service || player?.has_character_service)),
  );
  const hasSideUtility = hasHandhelds || hasWorlds;
  const hasBottom = lines.length > 0 || hasSideUtility;

  return <>
    <div className="profile-top-bar">
      <PlayersStrip players={roster} currentHandle={handle} isMe={isMe} avatarBase={avatarBase} />
      <VsMeBanner player={player} />
    </div>
    <PassportHero
      player={player}
      career={career}
      spotlight={spotlight}
      played={played}
      medals={player.medals || []}
      formPips={formPips}
      profile={profile}
      request={request}
      avatarBase={avatarBase}
      avatars={avatars}
      isMe={isMe}
      onUpdated={onUpdated}
    />
    {played.length > 0
      ? <GameDossiers played={played} spotlight={spotlight} covers={covers} unplayed={unplayed} lines={lines} />
      : <section className="profile-empty">
        <p>{isMe ? 'Finish a match in any game and it shows up here.' : `${player.name} has not logged any arcade matches yet.`}</p>
        <Link className="home-play" to="/arcade">{isMe ? 'Choose a game' : 'Browse games'}</Link>
      </section>}
    {hasBottom && <div className="profile-bento-bottom" data-split={lines.length > 0 && hasSideUtility ? 'true' : 'false'}>
      {lines.length > 0 && <RecentActivity lines={lines} />}
      {hasSideUtility && <div className="profile-utility-col">
        <HandheldsSection handhelds={player?.handhelds} isMe={isMe} />
        <WorldsSection player={player} isMe={isMe} />
      </div>}
    </div>}
  </>;
}

export default function ArcadeProfile() {
  const {handle} = useParams();
  const {supabase} = useSupabase();
  const session = useArcadeSession(supabase);
  const request = useArcadeRequest(supabase, 'Cozy Arcade');
  const covers = useArcadeCovers();
  const [theme, setTheme] = useState(savedArcadeTheme);
  const [loaded, setLoaded] = useState(null);
  const [error, setError] = useState('');
  const userId = session?.user?.id;
  const pageTitle = handle && loaded?.player?.name ? `${loaded.player.name} — Cozy Arcade` : 'Your arcade profile';
  usePageTitle(pageTitle);

  const load = useCallback(async () => {
    const endpoint = handle ? `players/${encodeURIComponent(handle)}` : 'player';
    const rankRequests = handle
      ? []
      : Object.keys(SAVED_RANKS).map(id => SAVED_RANKS[id](request).then(rank => [id, rank]).catch(() => [id, null]));
    const [player, rosterReply, bundle, ...entries] = await Promise.all([
      request(endpoint),
      request('players').catch(() => ({players: []})),
      request('package').catch(() => null),
      ...rankRequests,
    ]);
    const avatarBase = bundle?.avatar_base ? playerBase() + bundle.avatar_base : null;
    const avatars = Array.isArray(bundle?.avatars) ? bundle.avatars : [];
    const roster = Array.isArray(rosterReply?.players) ? rosterReply.players : [];
    return {player, ranks: Object.fromEntries(entries), roster, avatarBase, avatars};
  }, [request, handle]);

  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!userId) return undefined;
    let live = true;
    setLoaded(null);
    setError('');
    load()
      .then(next => {if (live) setLoaded(next);})
      .catch(err => {if (live) setError(err.message);});
    return () => {live = false;};
  }, [userId, load, attempt]);

  function handleUpdated(nextPlayer) {
    setLoaded(prev => {
      if (!prev) return prev;
      const nextRoster = prev.roster.map(entry => (entry.is_me
        ? {...entry, name: nextPlayer.name, banner: nextPlayer.card?.banner || entry.banner}
        : entry));
      return {...prev, player: nextPlayer, roster: nextRoster};
    });
  }

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try {localStorage.setItem(THEME_KEY, next);} catch {/* private window */}
  }

  return <main className="arcade" data-theme={theme} data-portal>
    <header className="arcade-bar">
      <a className="arcade-home" href="/">Cozy Commons</a>
      <h1><Link to="/arcade"><PortalLogo /></Link></h1>
      <button type="button" className="arcade-theme-toggle" aria-pressed={theme === 'light'} onClick={toggleTheme}>
        {theme === 'dark' ? <><Sun size={15} aria-hidden="true" />Light</> : <><Moon size={15} aria-hidden="true" />Dark</>}
      </button>
      <ArcadeAccount />
    </header>
    <div className="arcade-portal arcade-portal--profile">
      <ArcadeSubNav active="profile" />
      <div className="arcade-profile">
        {session === null
          ? <SignInGate title="Sign in to see your arcade profile">Your levels, best scores and recent matches are saved to your Cozy Commons account.</SignInGate>
          : error
            ? <div className="profile-empty"><p role="alert">{error}</p><button type="button" onClick={() => setAttempt(attempt + 1)}>Try again</button></div>
            : loaded
              ? <ProfileView
                player={loaded.player}
                ranks={loaded.ranks}
                roster={loaded.roster}
                handle={handle}
                covers={covers}
                avatarBase={loaded.avatarBase}
                avatars={loaded.avatars}
                request={request}
                onUpdated={handleUpdated}
              />
              : <p className="profile-loading" role="status">Loading your profile…</p>}
      </div>
    </div>
  </main>;
}
