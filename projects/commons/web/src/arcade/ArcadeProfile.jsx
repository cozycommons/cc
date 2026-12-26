import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Link, useParams} from 'react-router-dom';
import {AlertCircle, House, Moon, Sun} from 'lucide-react';
import {useCommonsIdentity} from '../components/commonsIdentity.js';
import {useSupabase} from '../contexts/SupabaseContext';
import ArcadeSubNav from './ArcadeSubNav';
import PortalLogo from './PortalLogo';
import {ArcadeAccount, SignInGate} from './ArcadeSignIn.jsx';
import {THEME_KEY, savedArcadeTheme} from './ArcadeSkeleton';
import {useArcadeRequest, usePageTitle} from './arcadeRequest.js';
import {useArcadeCovers} from './guestCatalog';
import {playerBase} from './playerOrigin';
import {SAVED_RANKS} from './savedRanks';
import {useArcadeSession} from './useArcadeSession.js';
import {
  buildActivityRhythm,
  buildFormPips,
  buildGameCards,
  buildMatchLines,
  computeCareer,
  pickSpotlight,
} from './profile/profileData.js';
import {fetchCached, getCached, invalidateUserCache, isCompleteProfile, prefetchCached, setCached} from './profile/profileCache.js';
import {PlayersStrip, VsMeBanner} from './profile/PlayersStrip.jsx';
import {PassportHero} from './profile/PassportHero.jsx';
import {PeerComparison} from './profile/PeerComparison.jsx';
import {GameDossiers} from './profile/GameDossiers.jsx';
import {HandheldsSection, WorldsSection} from './profile/HandheldsAndWorlds.jsx';
import {RecentActivity} from './profile/RecentActivity.jsx';
import './arcade.css';
import './arcade-profile.css';

const EMPTY_ARRAY = [];
const EMPTY_OBJ = {};
const PLAYER_TTL = 45_000;
const ROSTER_TTL = 60_000;
const PACKAGE_TTL = 5 * 60_000;

function needsClientRankFallback(player) {
  if (!player || player.is_me === false) return false;
  if (player.career) return false;
  return !(player.games || []).some(game => game.rank || game.combat_record);
}

function ProfileView({
  player,
  ranks,
  roster,
  handle,
  covers,
  avatarBase,
  avatars,
  handheldInstalled,
  request,
  switching,
  onRetry,
  onUpdated,
  onPrefetchPeer,
}) {
  const {profile} = useCommonsIdentity();
  const isMe = player?.is_me !== false;
  const activeRanks = isMe ? ranks : EMPTY_OBJ;
  const medals = player?.medals || EMPTY_ARRAY;
  const now = useMemo(() => Date.now(), [player]);

  const derived = useMemo(() => {
    const cards = buildGameCards(player, activeRanks);
    const played = cards.filter(card => card.played);
    const unplayed = cards.filter(card => !card.played && !card.hiddenWhenUnplayed);
    const showcaseId = player?.card?.showcase ?? player?.card?.showcase_game ?? '';
    const spotlight = pickSpotlight(played, showcaseId);
    const career = computeCareer(player, played, activeRanks);
    const lines = buildMatchLines(player);
    const formPips = buildFormPips(lines, 10);
    const rhythm = isMe ? buildActivityRhythm(player, lines, now) : null;
    return {played, unplayed, spotlight, career, lines, formPips, rhythm};
  }, [player, activeRanks, isMe, now]);

  const {played, unplayed, spotlight, career, lines, formPips, rhythm} = derived;
  const hasHandhelds = (player?.handhelds?.games?.length || 0) > 0;
  const hasWorlds = Boolean(
    player?.worlds?.minecraft?.linked
    || (isMe && (player?.worlds?.has_character_service || player?.has_character_service)),
  );
  const hasSideUtility = hasHandhelds || hasWorlds;
  const hasBottom = lines.length > 0 || hasSideUtility;
  const hasUnavailable = Array.isArray(player?.unavailable) && player.unavailable.length > 0;

  return <>
    <div className="profile-top-bar">
      <PlayersStrip
        players={roster}
        currentHandle={handle}
        isMe={isMe}
        avatarBase={avatarBase}
        onPrefetchPeer={onPrefetchPeer}
      />
      <VsMeBanner player={player} />
    </div>
    {hasUnavailable && <div className="profile-partial-notice" role="status">
      <AlertCircle size={15} aria-hidden="true" />
      <span>Some stats didn’t load.</span>
      <button type="button" className="profile-partial-retry" onClick={onRetry} disabled={switching}>
        {switching ? 'Retrying…' : 'Try again'}
      </button>
    </div>}
    <PassportHero
      player={player}
      career={career}
      spotlight={spotlight}
      played={played}
      medals={medals}
      formPips={formPips}
      profile={profile}
      request={request}
      avatarBase={avatarBase}
      avatars={avatars}
      isMe={isMe}
      onUpdated={onUpdated}
    />
    {!isMe && <PeerComparison player={player} />}
    {played.length > 0
      ? <GameDossiers
        played={played}
        spotlight={spotlight}
        covers={covers}
        unplayed={unplayed}
        lines={lines}
        isMe={isMe}
        now={now}
      />
      : <section className="profile-empty">
        <p>{isMe ? 'Finish a match in any game and it shows up here.' : `${player.name} has not logged any arcade matches yet.`}</p>
        <Link className="home-play" to="/arcade">{isMe ? 'Choose a game' : 'Browse games'}</Link>
      </section>}
    {hasBottom && <div className="profile-bento-bottom" data-split={lines.length > 0 && hasSideUtility ? 'true' : 'false'}>
      {lines.length > 0 && <RecentActivity lines={lines} rhythm={rhythm} now={now} />}
      {hasSideUtility && <div className="profile-utility-col">
        <HandheldsSection
          handhelds={player?.handhelds}
          isMe={isMe}
          handheldInstalled={handheldInstalled}
          request={request}
        />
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
  const userId = session?.user?.id || '';
  const targetKey = handle ? `peer:${handle.toLowerCase()}` : 'player:me';

  const [player, setPlayer] = useState(() => (userId ? getCached(userId, targetKey) ?? null : null));
  const [ranks, setRanks] = useState(EMPTY_OBJ);
  const [roster, setRoster] = useState(() => (userId ? getCached(userId, 'players') ?? EMPTY_ARRAY : EMPTY_ARRAY));
  const [bundle, setBundle] = useState(() => (userId ? getCached(userId, 'package') ?? null : null));
  const [error, setError] = useState('');
  const [switching, setSwitching] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const prevUserIdRef = useRef(userId);
  const activeUserIdRef = useRef(userId);
  const activeTargetKeyRef = useRef(targetKey);
  activeUserIdRef.current = userId;
  activeTargetKeyRef.current = targetKey;

  const pageTitle = userId && handle && player?.name ? player.name : 'Your arcade profile';
  usePageTitle(pageTitle);

  // Clear all in-memory state and previous user's cache whenever the signed-in account changes or signs out, before the next paint.
  useLayoutEffect(() => {
    const prevUserId = prevUserIdRef.current;
    if (prevUserId === userId) return;
    prevUserIdRef.current = userId;
    if (prevUserId) invalidateUserCache(prevUserId);
    const nextCachedPlayer = userId ? getCached(userId, targetKey) : undefined;
    setPlayer(nextCachedPlayer !== undefined && isCompleteProfile(nextCachedPlayer) ? nextCachedPlayer : null);
    setRanks(EMPTY_OBJ);
    setRoster(userId ? getCached(userId, 'players') ?? EMPTY_ARRAY : EMPTY_ARRAY);
    setBundle(userId ? getCached(userId, 'package') ?? null : null);
    setError('');
    setSwitching(false);
  }, [userId, targetKey]);

  // Load shared roster & package once per user session (cached across self <-> peer switches).
  useEffect(() => {
    if (!userId) return undefined;
    let live = true;
    fetchCached(userId, 'players', () => request('players').then(r => (Array.isArray(r?.players) ? r.players : EMPTY_ARRAY)), ROSTER_TTL)
      .then(list => {if (live) setRoster(list);})
      .catch(() => {});
    fetchCached(userId, 'package', () => request('package'), PACKAGE_TTL)
      .then(pkg => {if (live) setBundle(pkg);})
      .catch(() => {});
    return () => {live = false;};
  }, [userId, request]);

  // Load target player (instant from cache when available; never blanks PlayersStrip on same-user peer switch).
  useEffect(() => {
    if (!userId) return undefined;
    let live = true;
    const cached = getCached(userId, targetKey);
    if (cached !== undefined && isCompleteProfile(cached)) {
      setPlayer(cached);
      setError('');
      setSwitching(false);
    } else {
      setSwitching(true);
      setError('');
    }
    const endpoint = handle ? `players/${encodeURIComponent(handle)}` : 'player';
    fetchCached(userId, targetKey, () => request(endpoint), PLAYER_TTL, isCompleteProfile)
      .then(next => {
        if (!live) return;
        setPlayer(next);
        setSwitching(false);
        if (next?.is_me !== false && needsClientRankFallback(next)) {
          Promise.all(
            Object.keys(SAVED_RANKS).map(id => SAVED_RANKS[id](request).then(r => [id, r]).catch(() => [id, null])),
          ).then(entries => {
            if (live) setRanks(Object.fromEntries(entries));
          });
        } else {
          setRanks(EMPTY_OBJ);
        }
      })
      .catch(err => {
        if (!live) return;
        setSwitching(false);
        setPlayer(null);
        setError(err.message);
      });
    return () => {live = false;};
  }, [userId, handle, targetKey, request, attempt]);

  const handleRetry = useCallback(() => {
    if (userId) invalidateUserCache(userId, targetKey);
    setAttempt(count => count + 1);
  }, [userId, targetKey]);

  const handlePrefetchPeer = useCallback(peerHandle => {
    if (!userId) return;
    if (!peerHandle) {
      prefetchCached(userId, 'player:me', () => request('player'), PLAYER_TTL, isCompleteProfile);
      return;
    }
    const key = `peer:${peerHandle.toLowerCase()}`;
    prefetchCached(userId, key, () => request(`players/${encodeURIComponent(peerHandle)}`), PLAYER_TTL, isCompleteProfile);
  }, [userId, request]);

  const handleUpdated = useCallback(nextPlayer => {
    if (!userId || activeUserIdRef.current !== userId) return;
    const ownKeys = new Set(['player:me', targetKey]);
    if (nextPlayer?.username) ownKeys.add(`peer:${nextPlayer.username.toLowerCase()}`);
    // Guard against an in-flight card/name save completing after switching to another player's page.
    if (ownKeys.has(activeTargetKeyRef.current)) {
      setPlayer(nextPlayer);
    }
    for (const key of ownKeys) {
      if (isCompleteProfile(nextPlayer)) {
        setCached(userId, key, nextPlayer, PLAYER_TTL);
      } else {
        invalidateUserCache(userId, key);
      }
    }
    invalidateUserCache(userId, 'players');
    setRoster(prev => prev.map(entry => (entry.is_me
      ? {
        ...entry,
        name: nextPlayer.name,
        avatar: nextPlayer.avatar ?? entry.avatar,
        card: nextPlayer.card ? {...entry.card, ...nextPlayer.card} : entry.card,
      }
      : entry)));
  }, [userId, targetKey]);

  const avatarBase = bundle?.avatar_base ? playerBase() + bundle.avatar_base : null;
  const avatars = Array.isArray(bundle?.avatars) ? bundle.avatars : EMPTY_ARRAY;
  const handheldInstalled = Boolean(
    Array.isArray(bundle?.games) && bundle.games.some(g => g.id === 'handheld' && g.kind === 'web_bundle'),
  );

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try {localStorage.setItem(THEME_KEY, next);} catch {/* private window */}
  }

  return <main className="arcade" data-theme={theme} data-portal>
    <header className="arcade-bar">
      <a className="arcade-home" href="/"><House size={18} className="arcade-bar-icon" aria-hidden="true" /><span className="arcade-bar-label">Cozy Commons</span></a>
      <h1><Link to="/arcade"><PortalLogo /></Link></h1>
      <button type="button" className="arcade-theme-toggle" aria-pressed={theme === 'light'} onClick={toggleTheme}>
        {theme === 'dark' ? <><Sun size={15} aria-hidden="true" /><span className="arcade-bar-label">Light</span></> : <><Moon size={15} aria-hidden="true" /><span className="arcade-bar-label">Dark</span></>}
      </button>
      <ArcadeAccount />
    </header>
    <div className="arcade-portal arcade-portal--profile">
      <ArcadeSubNav active="profile" />
      <div className="arcade-profile" data-switching={switching && player ? 'true' : undefined}>
        {session === null
          ? <SignInGate title="Sign in to see your arcade profile">Your levels, best scores and recent matches are saved to your Cozy Commons account.</SignInGate>
          : error
            ? <div className="profile-empty"><p role="alert">{error}</p><button type="button" onClick={handleRetry}>Try again</button></div>
            : player
              ? <ProfileView
                key={`${userId}:${targetKey}`}
                player={player}
                ranks={ranks}
                roster={roster}
                handle={handle}
                covers={covers}
                avatarBase={avatarBase}
                avatars={avatars}
                handheldInstalled={handheldInstalled}
                request={request}
                switching={switching}
                onRetry={handleRetry}
                onUpdated={handleUpdated}
                onPrefetchPeer={handlePrefetchPeer}
              />
              : <p className="profile-loading" role="status">Loading your profile…</p>}
      </div>
    </div>
  </main>;
}
