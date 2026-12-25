import {useMemo, useState} from 'react';
import {Link} from 'react-router-dom';
import {Award, Crosshair, Crown, Flame, Gamepad2, Lock, Shield, Swords, Timer, Trophy, X} from 'lucide-react';
import {GameLogo} from './GameLogo.jsx';

const ICON_MAP = {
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
const ICON_ENTRIES = Object.entries(ICON_MAP);

export function medalIcon(medal) {
  const keys = [medal?.icon, medal?.kind, medal?.id, medal?.game]
    .filter(Boolean)
    .map(value => String(value).toLowerCase());
  for (const key of keys) {
    if (ICON_MAP[key]) return ICON_MAP[key];
    for (const [token, Icon] of ICON_ENTRIES) {
      if (key.includes(token)) return Icon;
    }
  }
  return Award;
}

export function TrophyShelf({medals}) {
  if (!Array.isArray(medals) || medals.length === 0) return null;

  return <section className="profile-medals-section" aria-labelledby="profile-medals">
    <h2 id="profile-medals">Medals</h2>
    <ul className="profile-medals">
      {medals.map((medal, index) => {
        const Icon = medalIcon(medal);
        const label = medal.label || medal.title || 'Medal';
        const detail = medal.detail || medal.description || '';
        return <li
          key={medal.id || `${label}-${index}`}
          className="profile-medal"
          data-tier={medal.tier || 'bronze'}
        >
          <span className="profile-medal-icon" aria-hidden="true">
            <Icon size={18} />
          </span>
          <div className="profile-medal-copy">
            <strong>{label}</strong>
            {detail && <span>{detail}</span>}
          </div>
        </li>;
      })}
    </ul>
  </section>;
}

export function TrophyCaseDrawer({medalProgress, onClose}) {
  const [filter, setFilter] = useState('all');
  const items = medalProgress?.items || [];
  const earnedCount = medalProgress?.earnedCount || 0;
  const totalCount = medalProgress?.totalCount || items.length;
  const byTier = medalProgress?.byTier || {gold: 0, silver: 0, bronze: 0};

  const visible = useMemo(() => {
    const filtered = filter === 'earned'
      ? items.filter(m => m.earned)
      : filter === 'locked'
        ? items.filter(m => !m.earned)
        : items;
    // Earned first (gold > silver > bronze), then locked sorted by closest progress.
    const tierRank = {gold: 3, silver: 2, bronze: 1};
    return [...filtered].sort((a, b) => {
      if (a.earned !== b.earned) return a.earned ? -1 : 1;
      if (a.earned) return (tierRank[b.tier] || 0) - (tierRank[a.tier] || 0);
      return (b.progress || 0) - (a.progress || 0);
    });
  }, [items, filter]);

  if (items.length === 0) return null;

  return <div className="profile-drawer profile-trophy-drawer" role="region" aria-label="Trophy case">
    <div className="profile-trophy-head">
      <div className="profile-trophy-summary">
        <h3><Trophy size={16} aria-hidden="true" /> Trophy case <span>{earnedCount}/{totalCount}</span></h3>
        <div className="profile-trophy-tiers">
          {byTier.gold > 0 && <span className="profile-tier-pill" data-tier="gold">{byTier.gold} Gold</span>}
          {byTier.silver > 0 && <span className="profile-tier-pill" data-tier="silver">{byTier.silver} Silver</span>}
          {byTier.bronze > 0 && <span className="profile-tier-pill" data-tier="bronze">{byTier.bronze} Bronze</span>}
        </div>
      </div>

      <div className="profile-trophy-controls">
        <div className="profile-trophy-filters" role="group" aria-label="Filter medals">
          <button type="button" className="profile-trophy-filter" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
            All ({totalCount})
          </button>
          <button type="button" className="profile-trophy-filter" aria-pressed={filter === 'earned'} onClick={() => setFilter('earned')}>
            Earned ({earnedCount})
          </button>
          {totalCount > earnedCount && <button type="button" className="profile-trophy-filter" aria-pressed={filter === 'locked'} onClick={() => setFilter('locked')}>
            Next up ({totalCount - earnedCount})
          </button>}
        </div>
        {onClose && <button type="button" className="profile-drawer-close" aria-label="Close trophy case" onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>}
      </div>
    </div>

    <div className="profile-trophy-grid">
      {visible.map(medal => {
        const Icon = medalIcon(medal);
        const pct = Math.round(Math.max(0, Math.min(1, Number(medal.progress) || 0)) * 100);
        const showBar = !medal.earned || Boolean(medal.next_tier);
        return <div
          key={medal.id}
          className="profile-trophy-plaque"
          data-earned={medal.earned ? 'true' : 'false'}
          data-tier={medal.tier || 'locked'}
        >
          <div className="profile-trophy-top">
            <span className="profile-trophy-badge" aria-hidden="true">
              {medal.earned ? <Icon size={16} /> : <Lock size={14} />}
            </span>
            <div className="profile-trophy-title">
              <strong>{medal.label}</strong>
              <span className="profile-trophy-detail">{medal.earned ? (medal.detail || medal.criteria) : (medal.criteria || medal.detail)}</span>
            </div>
            <GameLogo game={medal.game === 'handhelds' ? 'gba' : medal.game === 'minecraft' ? 'minecraft-beta' : medal.game} size={20} />
          </div>
          {showBar && <div className="profile-trophy-progress">
            <div className="profile-trophy-progress-meta">
              <span>{medal.earned && medal.next_tier ? `Upgrade to ${medal.next_tier}` : (medal.detail || 'Progress')}</span>
              <strong>{pct}%</strong>
            </div>
            <progress max={1} value={Math.max(0, Math.min(1, Number(medal.progress) || 0))} aria-label={`${medal.label} progress`} />
          </div>}
        </div>;
      })}
    </div>
  </div>;
}

export function UnplayedTray({unplayed}) {
  if (!Array.isArray(unplayed) || unplayed.length === 0) return null;

  return <p className="profile-unplayed">
    Not played yet:{' '}
    {unplayed.map(card => <Link
      key={card.id}
      className="profile-unplayed-chip"
      data-game={card.id}
      to={card.to}
    >
      {card.name}
    </Link>)}
  </p>;
}

export default TrophyShelf;
