import {Suspense, lazy, useEffect, useMemo, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {Check, ChevronDown, Copy, SlidersHorizontal, Trophy} from 'lucide-react';
import PlayerAvatar from '../../dice/components/PlayerAvatar.jsx';
import PlayerCharacter from '../PlayerCharacter.jsx';
import {clock} from '../RunHistory';
import {GameLogo} from './GameLogo.jsx';
import {TrophyCaseDrawer, medalIcon} from './TrophyShelf.jsx';
import {BANNERS, cleanRomTitle, formatPlaytime, resolveMedalProgress, shortPlatformLabel} from './profileData.js';

const ArcadeName = lazy(() => import('../ArcadeName.jsx'));
const CardStudioDrawer = lazy(() => import('./CardStudioDrawer.jsx'));

function initialCard(player) {
  const card = player?.card || {};
  return {
    bio: card.bio ?? player?.bio ?? '',
    banner: card.banner ?? player?.banner ?? BANNERS[0].id,
    showcase: card.showcase ?? card.showcase_game ?? player?.showcase ?? player?.showcase_game ?? '',
    avatar: player?.avatar || '',
  };
}

function PortraitFallback({avatarBase, avatar, profile, displayName}) {
  const [pixelMissing, setPixelMissing] = useState(false);
  useEffect(() => {setPixelMissing(false);}, [avatarBase, avatar]);

  if (avatarBase && avatar && !pixelMissing) {
    return <img
      className="profile-pixel-avatar"
      src={avatarBase + avatar}
      alt=""
      width={116}
      height={116}
      loading="eager"
      decoding="async"
      onError={() => setPixelMissing(true)}
    />;
  }
  return <PlayerAvatar profile={{...profile, display_name: displayName}} size={116} linkToProfile={false} />;
}

// Build up to 4 bold "Top Flex" trophy plaques from the player's best real highlights across games.
function buildTopFlexes(player, played = [], career = null) {
  const flexes = [];
  const byId = Object.fromEntries(played.map(card => [card.id, card]));

  const zm = byId['bo1-zm'];
  if (zm?.bests?.round != null) {
    const bestMap = (zm.mapBests || []).reduce((best, entry) => {
      const r = entry?.round ?? entry?.best_round ?? entry?.extras?.round ?? -1;
      const bestR = best?.round ?? best?.best_round ?? best?.extras?.round ?? -1;
      return r > bestR ? entry : best;
    }, null);
    const map = bestMap?.map_label || bestMap?.map || 'Black Ops Zombies';
    flexes.push({
      id: 'bo1-zm',
      logo: 'bo1-zm',
      tone: 'crimson',
      tag: 'Zombies',
      value: `Round ${zm.bests.round}`,
      detail: map,
    });
  }

  const tetris = byId.rstris;
  if (tetris?.standings?.sprint?.best_time_ms != null) {
    const place = tetris.tetrisRanks?.sprint;
    flexes.push({
      id: 'rstris-sprint',
      logo: 'rstris',
      tone: 'violet',
      tag: place != null ? `Sprint #${place}` : 'Tetris Sprint',
      value: clock(tetris.standings.sprint.best_time_ms),
      detail: '40 lines',
    });
  } else if (tetris?.standings?.battle?.rank != null) {
    flexes.push({
      id: 'rstris-battle',
      logo: 'rstris',
      tone: 'gold',
      tag: 'Tetris Battle',
      value: `Rank ${tetris.standings.battle.rank}`,
      detail: tetris.standings.battle.half_stars != null ? `${tetris.standings.battle.half_stars / 2}★` : 'Versus',
    });
  } else if (tetris?.standings?.marathon?.best_score != null) {
    flexes.push({
      id: 'rstris-marathon',
      logo: 'rstris',
      tone: 'cyan',
      tag: 'Marathon',
      value: tetris.standings.marathon.best_score.toLocaleString('en-US'),
      detail: tetris.standings.marathon.best_level != null ? `Level ${tetris.standings.marathon.best_level}` : 'High score',
    });
  }

  const bo1 = byId.bo1;
  if (bo1) {
    const gun = bo1.combatRecord?.loadout?.primary;
    const camo = bo1.combatRecord?.loadout?.primary_camo;
    flexes.push({
      id: 'bo1',
      logo: 'bo1',
      tone: 'amber',
      tag: bo1.rank ? (bo1.rank.prestige > 0 ? `BO1 P${bo1.rank.prestige} Lv ${bo1.rank.level}` : `BO1 Level ${bo1.rank.level}`) : 'Black Ops MP',
      value: bo1.kd ? `${bo1.kd} K/D` : bo1.winRate ? `${bo1.winRate} WR` : `${bo1.matches} games`,
      detail: gun && gun !== 'None' ? `${gun}${camo && camo !== 'None' ? ` · ${camo}` : ''}` : 'Multiplayer',
    });
  }

  const mw2 = byId.mw2;
  if (mw2 && flexes.length < 4) {
    const gun = mw2.combatRecord?.held?.label || mw2.rank?.held?.label;
    flexes.push({
      id: 'mw2',
      logo: 'mw2',
      tone: 'moss',
      tag: 'MW3',
      value: mw2.rank ? `Level ${mw2.rank.level}` : mw2.kd ? `${mw2.kd} K/D` : `${mw2.matches} games`,
      detail: gun || 'Multiplayer',
    });
  }

  const trainerGame = (player?.handhelds?.games || []).find(g => g.trainer || g.gen3?.trainer);
  if (trainerGame && flexes.length < 4) {
    const trainer = trainerGame.trainer || trainerGame.gen3?.trainer;
    const clockText = formatPlaytime(trainerGame.save_play_seconds ?? trainerGame.play_seconds ?? (trainerGame.play_ms ? Math.floor(trainerGame.play_ms / 1000) : 0));
    const romName = cleanRomTitle(trainerGame.name || trainerGame.title);
    const shortPlat = shortPlatformLabel(trainerGame.platform_slug || trainerGame.platform);
    flexes.push({
      id: 'handheld',
      logo: 'pokemon',
      tone: 'indigo',
      tag: `${shortPlat} Trainer`,
      value: `Trainer ${trainer}`,
      detail: clockText ? `${romName} · ${clockText}` : romName,
    });
  }

  const halo = byId['halo-ce'];
  if (halo && flexes.length < 4) {
    flexes.push({
      id: 'halo-ce',
      logo: 'halo-ce',
      tone: 'cyan',
      tag: 'Halo: CE',
      value: halo.haloMissions?.length > 0 ? `${halo.haloMissions.length}/10 Missions` : halo.winRate ? `${halo.winRate} WR` : `Level ${halo.rank?.level || 1}`,
      detail: halo.kd ? `${halo.kd} K/D` : `${halo.matches} matches`,
    });
  }

  const bf = byId.openbf;
  if (bf && flexes.length < 4) {
    flexes.push({
      id: 'openbf',
      logo: 'openbf',
      tone: 'gold',
      tag: 'Battlefront',
      value: bf.openbfStory?.completedCount > 0
        ? `Story ${bf.openbfStory.completedCount}/${bf.openbfStory.total}`
        : bf.winRate
          ? `${bf.winRate} WR`
          : bf.bests?.captures != null
            ? `${bf.bests.captures} caps`
            : `Level ${bf.rank?.level || 1}`,
      detail: `${bf.matches} battles`,
    });
  }

  if (flexes.length === 0 && career?.playtime) {
    flexes.push({
      id: 'playtime',
      logo: 'arcade',
      tone: 'gold',
      tag: 'Time played',
      value: career.playtime,
      detail: `${career.gamesPlayed} of ${career.totalGames} games`,
    });
  }

  return flexes.slice(0, 4);
}

export function PassportHero({
  player,
  career,
  played = [],
  medals = [],
  formPips = [],
  profile,
  request,
  avatarBase,
  avatars,
  isMe: isMeProp,
  onUpdated,
}) {
  const isMe = isMeProp ?? (player?.is_me !== false);
  const [names, setNames] = useState(() => ({name: player.name, nickname: player.nickname || ''}));
  const [drawer, setDrawer] = useState(null); // null | 'rename' | 'studio' | 'trophies'
  const [nameDraft, setNameDraft] = useState(null);
  const [savedCard, setSavedCard] = useState(() => initialCard(player));
  const [cardDraft, setCardDraft] = useState(() => initialCard(player));
  const [savingCard, setSavingCard] = useState(false);
  const [cardStatus, setCardStatus] = useState('');
  const [cardError, setCardError] = useState('');
  const [copied, setCopied] = useState(false);
  const [badgeMissing, setBadgeMissing] = useState(false);
  const copyTimer = useRef(null);

  const mountedRef = useRef(true);
  const dirtyRef = useRef(false);

  const dirty = cardDraft.bio.trim() !== savedCard.bio.trim()
    || cardDraft.banner !== savedCard.banner
    || cardDraft.showcase !== savedCard.showcase
    || cardDraft.avatar !== savedCard.avatar;
  dirtyRef.current = dirty;

  // Sync hero identity & card whenever `player` refreshes (e.g. after Try again or navigating peers).
  useEffect(() => {
    setNames({name: player.name, nickname: player.nickname || ''});
    const nextCard = initialCard(player);
    setSavedCard(nextCard);
    if (!dirtyRef.current) {
      setCardDraft(nextCard);
    }
    setBadgeMissing(false);
  }, [player]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, []);

  const customizing = drawer === 'studio';
  const renaming = drawer === 'rename';
  const trophyOpen = drawer === 'trophies';

  const username = player.username || (isMe ? profile?.username : null) || null;
  const realSource = isMe ? (player.real_name || profile?.display_name) : player.real_name;
  const realName = (realSource && realSource.trim().toLowerCase() !== (names.name || '').trim().toLowerCase())
    ? realSource.trim()
    : null;
  const avatarProfile = useMemo(
    () => (isMe
      ? profile
      : {user_id: player.user_id, display_name: names.name, avatar_url: player.avatar_url}),
    [isMe, profile, player.user_id, player.avatar_url, names.name],
  );

  const activeBanner = (customizing ? cardDraft.banner : savedCard.banner) || BANNERS[0].id;
  const activeAvatar = (customizing ? cardDraft.avatar : savedCard.avatar) || player.avatar || '';
  const activeBio = (customizing ? cardDraft.bio : savedCard.bio)?.trim() || '';

  useEffect(() => {setBadgeMissing(false);}, [avatarBase, activeAvatar]);

  const minecraft = player?.worlds?.minecraft?.linked ? player.worlds.minecraft : null;
  const flexes = useMemo(() => buildTopFlexes(player, played, career), [player, played, career]);
  const medalProgress = useMemo(() => resolveMedalProgress(player), [player]);
  const hasTrophyCase = medalProgress.totalCount > 0;
  const hasRibbon = medals.length > 0 || hasTrophyCase || formPips.length > 0 || career?.playtime || career?.arcadeLevel > 0;

  async function copyProfileLink() {
    if (!username || typeof window === 'undefined' || !navigator.clipboard?.writeText) return;
    const url = `${window.location.origin}/arcade/profile/${encodeURIComponent(username)}`;
    try {
      await navigator.clipboard.writeText(url);
      if (!mountedRef.current) return;
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => {if (mountedRef.current) setCopied(false);}, 2000);
    } catch {
      if (mountedRef.current) setCopied(false);
    }
  }

  function patchDraft(patch) {
    setCardDraft(prev => ({...prev, ...patch}));
    setCardStatus('');
    setCardError('');
  }

  async function saveCard(event) {
    event.preventDefault();
    if (!dirty || savingCard) return;
    setSavingCard(true);
    setCardStatus('');
    setCardError('');
    try {
      const payload = {
        bio: cardDraft.bio.trim(),
        banner: cardDraft.banner,
        showcase: cardDraft.showcase || '',
        ...(cardDraft.avatar !== savedCard.avatar ? {avatar: cardDraft.avatar} : {}),
      };
      const next = await request('profile/card', 'PUT', payload);
      if (!mountedRef.current) return;
      const nextCard = next?.card || next || {};
      const updated = {
        bio: nextCard.bio ?? payload.bio,
        banner: nextCard.banner ?? payload.banner,
        showcase: nextCard.showcase ?? nextCard.showcase_game ?? payload.showcase,
        avatar: next?.avatar ?? cardDraft.avatar,
      };
      setSavedCard(updated);
      setCardDraft(updated);
      setCardStatus('Card saved');
      onUpdated?.({
        ...player,
        avatar: updated.avatar || player.avatar,
        card: {
          ...player.card,
          bio: updated.bio,
          banner: updated.banner,
          showcase: updated.showcase,
        },
      });
    } catch (err) {
      if (mountedRef.current) setCardError(err?.message || 'Could not save card.');
    } finally {
      if (mountedRef.current) setSavingCard(false);
    }
  }

  return <section className="profile-card profile-who" data-banner={activeBanner} aria-label="Player passport">
    <div className="profile-stage-grid">
      <div className="profile-pedestal">
        <div className="profile-pedestal-frame">
          <PlayerCharacter url={player.character_url} size={156} priority>
            <PortraitFallback
              avatarBase={avatarBase}
              avatar={activeAvatar}
              profile={avatarProfile}
              displayName={names.name}
            />
          </PlayerCharacter>
          {player.character_url && avatarBase && activeAvatar && !badgeMissing && <img
            className="profile-portrait-badge"
            src={avatarBase + activeAvatar}
            alt=""
            width={34}
            height={34}
            loading="lazy"
            decoding="async"
            onError={() => setBadgeMissing(true)}
          />}
        </div>
        {career?.arcadeLevel > 0 && <span className="profile-level-stamp">
          Lv {career.arcadeLevel.toLocaleString('en-US')}
        </span>}
        {!player.character_url && isMe && player?.worlds?.has_character_service && <Link className="profile-dress-cta" to="/arcade">
          Dress character
        </Link>}
      </div>

      <div className="profile-card-main">
        <div className="profile-card-head">
          <div className="profile-name-block">
            <h2>{names.name}</h2>
            <div className="profile-meta-line">
              {realName
                ? <span className="profile-subname">{realName}{username && ` · @${username}`}</span>
                : username
                  ? <span className="profile-subname">@{username}</span>
                  : null}
              {minecraft && <Link className="profile-mc-tag" to="/arcade/minecraft">
                <GameLogo game="minecraft-beta" size={14} />
                <span>{minecraft.ign || minecraft.username}</span>
              </Link>}
            </div>
          </div>

          <div className="profile-hero-actions">
            {username && <button
              type="button"
              className="profile-action-btn"
              data-copied={copied ? 'true' : undefined}
              onClick={copyProfileLink}
            >
              {copied ? <><Check size={14} aria-hidden="true" />Copied!</> : <><Copy size={14} aria-hidden="true" />Copy link</>}
            </button>}
            {isMe && <>
              <button
                type="button"
                className="profile-action-btn"
                aria-expanded={renaming}
                onClick={() => setDrawer(cur => (cur === 'rename' ? null : 'rename'))}
              >
                {names.nickname ? 'Change arcade name' : 'Pick an arcade name'}
              </button>
              <button
                type="button"
                className="profile-action-btn"
                aria-expanded={customizing}
                onClick={() => setDrawer(cur => (cur === 'studio' ? null : 'studio'))}
              >
                <SlidersHorizontal size={14} aria-hidden="true" />
                Customize card
              </button>
            </>}
          </div>
        </div>

        {activeBio && <p className="profile-bio">{activeBio}</p>}

        {flexes.length > 0 && <div className="profile-flexes" aria-label="Top highlights">
          {flexes.map(item => <div key={item.id} className="profile-flex-plaque" data-tone={item.tone}>
            <div className="profile-flex-head">
              <GameLogo game={item.logo} size={18} />
              <span className="profile-flex-tag" title={item.tag}>{item.tag}</span>
            </div>
            <strong title={item.value}>{item.value}</strong>
            <span className="profile-flex-detail" title={item.detail}>{item.detail}</span>
          </div>)}
        </div>}
      </div>
    </div>

    {hasRibbon && <div className="profile-stamp-ribbon">
      <div className="profile-stamps" aria-label="Earned medals">
        {medals.slice(0, 4).map((medal, index) => {
          const Icon = medalIcon(medal);
          return <span
            key={medal.id || index}
            className="profile-stamp"
            data-tier={medal.tier || 'bronze'}
            title={medal.detail || undefined}
          >
            <Icon size={14} aria-hidden="true" />
            <strong>{medal.label || medal.title}</strong>
          </span>;
        })}
        {hasTrophyCase && <button
          type="button"
          className="profile-stamp-trigger"
          aria-expanded={trophyOpen}
          onClick={() => setDrawer(cur => (cur === 'trophies' ? null : 'trophies'))}
        >
          <Trophy size={13} aria-hidden="true" />
          <span>{medalProgress.earnedCount}/{medalProgress.totalCount} medals</span>
          <ChevronDown size={13} aria-hidden="true" />
        </button>}
      </div>

      <div className="profile-ribbon-right">
        {career?.playtime && <span className="profile-ribbon-stat">{career.playtime} played</span>}
        {career?.gamesPlayed > 0 && <span className="profile-ribbon-stat">{career.gamesPlayed} of {career.totalGames} games</span>}
        {formPips.length > 0 && <div className="profile-form-strip" aria-label="Recent form">
          {formPips.slice(0, 8).map(pip => <span
            key={pip.id}
            className="profile-form-pip"
            data-tone={pip.tone}
            title={pip.title}
          >
            {pip.label}
          </span>)}
        </div>}
      </div>
    </div>}

    {trophyOpen && <TrophyCaseDrawer medalProgress={medalProgress} onClose={() => setDrawer(null)} />}

    {isMe && renaming && <div className="profile-drawer">
      <Suspense fallback={<p className="profile-drawer-loading">Loading…</p>}>
        <ArcadeName
          request={request}
          value={names.nickname}
          draft={nameDraft}
          onDraft={setNameDraft}
          onSaved={next => {
            setNames(next);
            onUpdated?.({...player, ...next});
          }}
        />
      </Suspense>
    </div>}

    {isMe && customizing && <Suspense fallback={<div className="profile-drawer"><p className="profile-drawer-loading">Loading…</p></div>}>
      <CardStudioDrawer
        cardDraft={cardDraft}
        savedCard={savedCard}
        dirty={dirty}
        savingCard={savingCard}
        cardStatus={cardStatus}
        cardError={cardError}
        names={names}
        username={username}
        player={player}
        avatarProfile={avatarProfile}
        avatarBase={avatarBase}
        avatars={avatars}
        played={played}
        flexes={flexes}
        career={career}
        onChange={patchDraft}
        onReset={() => {
          setCardDraft(savedCard);
          setCardStatus('');
          setCardError('');
        }}
        onSubmit={saveCard}
      />
    </Suspense>}
  </section>;
}

export default PassportHero;
