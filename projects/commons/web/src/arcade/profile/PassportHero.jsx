import {useEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {Award, Check, Copy, Crosshair, Crown, Flame, Gamepad2, Pickaxe, Shield, SlidersHorizontal, Swords, Timer, Trophy} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import PlayerAvatar from '../../dice/components/PlayerAvatar.jsx';
import ArcadeName, {otherName} from '../ArcadeName.jsx';
import PlayerCharacter from '../PlayerCharacter.jsx';
import {BANNERS, GAME_META, SHOWCASE_OPTIONS} from './profileData.js';

const MEDAL_ICONS = {
  award: Award,
  battle: Swords,
  campaign: Shield,
  champion: Trophy,
  crosshair: Crosshair,
  crown: Crown,
  flame: Flame,
  gamepad: Gamepad2,
  handheld: Gamepad2,
  headshots: Crosshair,
  kills: Crosshair,
  medal: Award,
  prestige: Crown,
  rank: Trophy,
  round: Flame,
  shield: Shield,
  sprint: Timer,
  streak: Flame,
  swords: Swords,
  timer: Timer,
  trophy: Trophy,
  veteran: Shield,
  zombies: Flame,
};

function medalIcon(medal) {
  const keys = [medal?.icon, medal?.kind, medal?.id, medal?.game]
    .filter(Boolean)
    .map(value => String(value).toLowerCase());
  for (const key of keys) {
    if (MEDAL_ICONS[key]) return MEDAL_ICONS[key];
    for (const [token, Icon] of Object.entries(MEDAL_ICONS)) {
      if (key.includes(token)) return Icon;
    }
  }
  return Award;
}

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
      width={96}
      height={96}
      loading="lazy"
      decoding="async"
      onError={() => setPixelMissing(true)}
    />;
  }
  return <PlayerAvatar profile={{...profile, display_name: displayName}} size={96} linkToProfile={false} />;
}

function buildMix(played) {
  if (!Array.isArray(played) || played.length === 0) return [];
  const weights = played.map(card => ({
    id: card.id,
    label: GAME_META[card.id]?.short || card.name,
    weight: Math.max(1, (card.matches || 0) * 3 + (card.seconds ? Math.round(card.seconds / 600) : 0) + (card.rank?.level || 0)),
  }));
  const total = weights.reduce((sum, item) => sum + item.weight, 0);
  if (total <= 0) return [];
  return weights
    .sort((a, b) => b.weight - a.weight)
    .map(item => ({...item, pct: Math.max(6, Math.round((item.weight / total) * 100))}));
}

export function PassportHero({
  player,
  career,
  spotlight,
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
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(null);
  const [customizing, setCustomizing] = useState(false);
  const [savedCard, setSavedCard] = useState(() => initialCard(player));
  const [cardDraft, setCardDraft] = useState(() => initialCard(player));
  const [savingCard, setSavingCard] = useState(false);
  const [cardStatus, setCardStatus] = useState('');
  const [cardError, setCardError] = useState('');
  const [copied, setCopied] = useState(false);
  const [badgeMissing, setBadgeMissing] = useState(false);
  const copyTimer = useRef(null);

  const identityKey = `${player?.user_id ?? ''}:${player?.username ?? ''}:${isMe ? 'me' : 'other'}`;
  const prevIdentity = useRef(identityKey);
  useEffect(() => {
    if (prevIdentity.current === identityKey) return;
    prevIdentity.current = identityKey;
    setNames({name: player.name, nickname: player.nickname || ''});
    const nextCard = initialCard(player);
    setSavedCard(nextCard);
    setCardDraft(nextCard);
    setRenaming(false);
    setNameDraft(null);
    setCustomizing(false);
    setCardStatus('');
    setCardError('');
  }, [identityKey, player]);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  const username = player.username || (isMe ? profile?.username : null) || null;
  const realSource = isMe ? (player.real_name || profile?.display_name) : player.real_name;
  const realName = otherName(realSource, names.name);
  const avatarProfile = isMe
    ? profile
    : {user_id: player.user_id, display_name: names.name, avatar_url: player.avatar_url};

  const activeBanner = (customizing ? cardDraft.banner : savedCard.banner) || BANNERS[0].id;
  const activeAvatar = (customizing ? cardDraft.avatar : savedCard.avatar) || player.avatar || '';
  const activeBio = savedCard.bio?.trim() || '';

  const dirty = cardDraft.bio.trim() !== savedCard.bio.trim()
    || cardDraft.banner !== savedCard.banner
    || cardDraft.showcase !== savedCard.showcase
    || cardDraft.avatar !== savedCard.avatar;

  const minecraft = player?.worlds?.minecraft?.linked ? player.worlds.minecraft : null;
  const handheldCount = player?.handhelds?.games?.length || 0;
  const mix = buildMix(played);
  const hasSidekick = mix.length > 0 || medals.length > 0 || formPips.length > 0;

  async function copyProfileLink() {
    if (!username || typeof window === 'undefined') return;
    const url = `${window.location.origin}/arcade/profile/${encodeURIComponent(username)}`;
    try {
      await navigator.clipboard?.writeText(url);
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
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
      setCardError(err?.message || 'Could not save card.');
    } finally {
      setSavingCard(false);
    }
  }

  const secondHud = career?.kd
    ? {label: 'Career K/D', value: career.kd}
    : {label: 'Matches', value: (career?.matches ?? 0).toLocaleString('en-US')};
  const fourthHud = career?.playtime
    ? {label: 'Time played', value: career.playtime}
    : spotlight?.headline
      ? {label: spotlight.headline.label, value: spotlight.headline.value}
      : {label: 'Matches', value: (career?.matches ?? 0).toLocaleString('en-US')};

  return <div className="profile-bento-top" data-has-sidekick={hasSidekick ? 'true' : 'false'}>
    <section className="profile-hero profile-who" data-banner={activeBanner} aria-label="Player passport">
      <div className="profile-hero-main">
        <div className="profile-portrait">
          <PlayerCharacter url={player.character_url} size={112}>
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
            width={30}
            height={30}
            loading="lazy"
            decoding="async"
            onError={() => setBadgeMissing(true)}
          />}
        </div>

        <div className="profile-identity">
          <div className="profile-identity-top">
            <div>
              <h2>{names.name}</h2>
              {realName
                ? <p className="profile-subname">{realName}{username && ` · @${username}`}</p>
                : username
                  ? <p className="profile-subname">@{username}</p>
                  : null}
            </div>
            <div className="profile-hero-actions">
              {username && <button type="button" className="profile-action-btn" onClick={copyProfileLink}>
                {copied ? <><Check size={14} aria-hidden="true" />Copied</> : <><Copy size={14} aria-hidden="true" />Copy link</>}
              </button>}
              {isMe && <>
                <button
                  type="button"
                  className="profile-action-btn"
                  aria-expanded={renaming}
                  onClick={() => {setRenaming(open => !open); setCustomizing(false);}}
                >
                  {names.nickname ? 'Change arcade name' : 'Pick an arcade name'}
                </button>
                <button
                  type="button"
                  className="profile-action-btn"
                  aria-expanded={customizing}
                  onClick={() => {setCustomizing(open => !open); setRenaming(false);}}
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  Customize card
                </button>
              </>}
            </div>
          </div>

          {activeBio && <p className="profile-bio">{activeBio}</p>}

          {(minecraft || handheldCount > 0) && <div className="profile-world-chips">
            {minecraft && <Link className="profile-world-chip" to="/arcade/minecraft">
              <Pickaxe size={13} aria-hidden="true" />
              <span>Minecraft: {minecraft.ign || minecraft.username}</span>
            </Link>}
            {handheldCount > 0 && <span className="profile-world-chip">
              <Gamepad2 size={13} aria-hidden="true" />
              <span>{handheldCount} {handheldCount === 1 ? 'handheld' : 'handhelds'}</span>
            </span>}
          </div>}
        </div>
      </div>

      {isMe && renaming && <div className="profile-drawer">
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
      </div>}

      {isMe && customizing && <div className="profile-drawer">
        <form className="profile-studio" onSubmit={saveCard}>
          <div className="profile-studio-row">
            <div className="profile-studio-field">
              <label htmlFor="profile-card-bio">Bio</label>
              <Input
                id="profile-card-bio"
                type="text"
                maxLength={120}
                placeholder="Short note on your card"
                value={cardDraft.bio}
                onChange={event => {
                  setCardDraft(prev => ({...prev, bio: event.target.value}));
                  setCardStatus('');
                  setCardError('');
                }}
              />
            </div>

            <div className="profile-studio-field">
              <label htmlFor="profile-card-showcase">Featured game</label>
              <select
                id="profile-card-showcase"
                className="profile-studio-select"
                value={cardDraft.showcase}
                onChange={event => {
                  setCardDraft(prev => ({...prev, showcase: event.target.value}));
                  setCardStatus('');
                  setCardError('');
                }}
              >
                {SHOWCASE_OPTIONS.map(option => <option key={option.id || 'auto'} value={option.id}>{option.label}</option>)}
              </select>
            </div>
          </div>

          <fieldset className="profile-studio-field">
            <legend>Banner theme</legend>
            <div className="profile-banner-grid" role="group" aria-label="Banner theme">
              {BANNERS.map(banner => <button
                key={banner.id}
                type="button"
                className="profile-banner-swatch"
                data-banner={banner.id}
                aria-pressed={cardDraft.banner === banner.id}
                onClick={() => {
                  setCardDraft(prev => ({...prev, banner: banner.id}));
                  setCardStatus('');
                  setCardError('');
                }}
              >
                <span>{banner.label}</span>
              </button>)}
            </div>
          </fieldset>

          {Array.isArray(avatars) && avatars.length > 0 && avatarBase && <fieldset className="profile-studio-field">
            <legend>Pixel avatar</legend>
            <div className="profile-avatar-grid" role="group" aria-label="Pixel avatar">
              {avatars.map((item, index) => <button
                key={item}
                type="button"
                className="profile-avatar-option"
                aria-pressed={cardDraft.avatar === item}
                aria-label={`Avatar ${index + 1}`}
                onClick={() => {
                  setCardDraft(prev => ({...prev, avatar: item}));
                  setCardStatus('');
                  setCardError('');
                }}
              >
                <img src={avatarBase + item} alt="" width={32} height={32} loading="lazy" decoding="async" />
              </button>)}
            </div>
          </fieldset>}

          <div className="profile-studio-footer">
            <Button type="submit" disabled={!dirty || savingCard}>
              {savingCard ? 'Saving…' : 'Save card'}
            </Button>
            {cardError && <p className="profile-studio-error" role="alert">{cardError}</p>}
            {!cardError && cardStatus && <p className="profile-studio-status" role="status">{cardStatus}</p>}
          </div>
        </form>
      </div>}

      {career && <div className="profile-hud" aria-label="Career summary">
        <div className="profile-hud-cell">
          <span>Arcade level</span>
          <strong>{career.arcadeLevel > 0 ? career.arcadeLevel.toLocaleString('en-US') : '0'}</strong>
        </div>
        <div className="profile-hud-cell">
          <span>{secondHud.label}</span>
          <strong>{secondHud.value}</strong>
        </div>
        <div className="profile-hud-cell">
          <span>Games played</span>
          <strong>{career.gamesPlayed} of {career.totalGames}</strong>
        </div>
        <div className="profile-hud-cell">
          <span>{fourthHud.label}</span>
          <strong>{fourthHud.value}</strong>
        </div>
      </div>}
    </section>

    {hasSidekick && <aside className="profile-sidekick" aria-label="Playstyle and medals">
      {mix.length > 0 && <div className="profile-sidekick-block">
        <span className="profile-sidekick-label">Playstyle mix</span>
        <div className="profile-mix-bar" role="img" aria-label={mix.map(item => `${item.label} ${item.pct}%`).join(', ')}>
          {mix.map(item => <span key={item.id} className="profile-mix-seg" data-game={item.id} style={{flexGrow: item.weight}} />)}
        </div>
        <div className="profile-mix-legend">
          {mix.slice(0, 4).map(item => <span key={item.id} className="profile-mix-item" data-game={item.id}>
            <i aria-hidden="true" />
            <span>{item.label}</span>
          </span>)}
        </div>
      </div>}

      {medals.length > 0 && <div className="profile-sidekick-block">
        <span className="profile-sidekick-label">Medals ({medals.length})</span>
        <ul className="profile-medal-pins">
          {medals.slice(0, 4).map((medal, index) => {
            const Icon = medalIcon(medal);
            return <li key={medal.id || index} className="profile-medal-pin" data-tier={medal.tier || 'bronze'}>
              <span className="profile-medal-pin-icon" aria-hidden="true"><Icon size={15} /></span>
              <div>
                <strong>{medal.label || medal.title}</strong>
                {medal.detail && <span>{medal.detail}</span>}
              </div>
            </li>;
          })}
        </ul>
      </div>}

      {formPips.length > 0 && <div className="profile-sidekick-block">
        <span className="profile-sidekick-label">Recent form</span>
        <div className="profile-form-strip" aria-label="Recent form">
          {formPips.slice(0, 10).map(pip => <span
            key={pip.id}
            className="profile-form-pip"
            data-tone={pip.tone}
            title={pip.title}
          >
            {pip.label}
          </span>)}
        </div>
      </div>}
    </aside>}
  </div>;
}

export default PassportHero;
