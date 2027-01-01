import {useEffect, useRef, useState} from 'react';
import {Check, Copy, RotateCcw} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import PlayerAvatar from '../../dice/components/PlayerAvatar.jsx';
import PlayerCharacter from '../PlayerCharacter.jsx';
import {GameLogo} from './GameLogo.jsx';
import {BANNERS, SHOWCASE_OPTIONS} from './profileData.js';

export function CardStudioDrawer({
  cardDraft,
  savedCard,
  dirty,
  savingCard,
  cardStatus,
  cardError,
  names,
  username,
  player,
  avatarProfile,
  avatarBase,
  avatars,
  played = [],
  flexes = [],
  career,
  onChange,
  onReset,
  onSubmit,
}) {
  const [summaryCopied, setSummaryCopied] = useState(false);
  const copyTimer = useRef(null);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  const previewGameId = cardDraft.showcase || played[0]?.id || '';
  const previewCard = played.find(c => c.id === previewGameId) || played[0] || null;
  const previewAvatar = cardDraft.avatar || player?.avatar || '';
  const showMw2Option = played.some(c => c.id === 'mw2') || cardDraft.showcase === 'mw2';
  const showcaseOptions = showMw2Option ? SHOWCASE_OPTIONS : SHOWCASE_OPTIONS.filter(o => o.id !== 'mw2');

  async function copySummary() {
    const bits = [
      username ? `${names.name} (@${username})` : names.name,
      career?.arcadeLevel > 0 ? `Lv ${career.arcadeLevel}` : null,
      ...flexes.slice(0, 3).map(f => `${f.tag}: ${f.value}`),
    ].filter(Boolean);
    const url = username && typeof window !== 'undefined'
      ? `${window.location.origin}/arcade/profile/${encodeURIComponent(username)}`
      : '';
    const text = url ? `${bits.join(' · ')} — ${url}` : bits.join(' · ');
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(text);
      setSummaryCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => {
        copyTimer.current = null;
        setSummaryCopied(false);
      }, 2000);
    } catch {
      setSummaryCopied(false);
    }
  }

  return <div className="profile-drawer">
    <form className="profile-studio" onSubmit={onSubmit}>
      <div className="profile-studio-preview" data-banner={cardDraft.banner || BANNERS[0].id} aria-label="Live calling card preview">
        <div className="profile-studio-preview-avatar">
          <PlayerCharacter url={player?.character_url} size={52}>
            {avatarBase && previewAvatar
              ? <img className="profile-pixel-avatar" src={avatarBase + previewAvatar} alt="" width={44} height={44} />
              : <PlayerAvatar profile={{...avatarProfile, display_name: names.name}} size={44} linkToProfile={false} />}
          </PlayerCharacter>
        </div>
        <div className="profile-studio-preview-copy">
          <div className="profile-studio-preview-top">
            <strong>{names.name}</strong>
            {username && <span>@{username}</span>}
          </div>
          <p>{BANNERS.find(b => b.id === (cardDraft.banner || BANNERS[0].id))?.label || 'Starfall Night'} · Live preview above</p>
        </div>
        {previewCard && <div className="profile-studio-preview-feat">
          <GameLogo game={previewCard.id} size={18} />
          <span>{previewCard.headline?.value || previewCard.name}</span>
        </div>}
      </div>

      <div className="profile-studio-row">
        <div className="profile-studio-field">
          <div className="profile-studio-label-row">
            <label htmlFor="profile-card-bio">Bio</label>
            <span className="profile-studio-counter">{cardDraft.bio.length}/120</span>
          </div>
          <Input
            id="profile-card-bio"
            type="text"
            maxLength={120}
            placeholder="Short note on your card"
            value={cardDraft.bio}
            onChange={event => onChange({bio: event.target.value})}
          />
        </div>

        <div className="profile-studio-field">
          <label htmlFor="profile-card-showcase">Featured game</label>
          <select
            id="profile-card-showcase"
            className="profile-studio-select"
            value={cardDraft.showcase}
            onChange={event => onChange({showcase: event.target.value})}
          >
            {showcaseOptions.map(option => <option key={option.id || 'auto'} value={option.id}>{option.label}</option>)}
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
            onClick={() => onChange({banner: banner.id})}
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
            onClick={() => onChange({avatar: item})}
          >
            <img src={avatarBase + item} alt="" width={32} height={32} loading="lazy" decoding="async" />
          </button>)}
        </div>
      </fieldset>}

      <div className="profile-studio-footer">
        <Button type="submit" disabled={!dirty || savingCard}>
          {savingCard ? 'Saving…' : 'Save card'}
        </Button>
        {dirty && !savingCard && savedCard && <button type="button" className="profile-studio-secondary" onClick={onReset}>
          <RotateCcw size={14} aria-hidden="true" />
          Reset
        </button>}
        <button type="button" className="profile-studio-secondary" onClick={copySummary}>
          {summaryCopied ? <><Check size={14} aria-hidden="true" />Summary copied</> : <><Copy size={14} aria-hidden="true" />Copy flex summary</>}
        </button>
        {cardError && <p className="profile-studio-error" role="alert">{cardError}</p>}
        {!cardError && cardStatus && <p className="profile-studio-status" role="status">{cardStatus}</p>}
      </div>
    </form>
  </div>;
}

export default CardStudioDrawer;
