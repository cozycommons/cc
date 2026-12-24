import {Link} from 'react-router-dom';
import {Award, Crosshair, Crown, Flame, Gamepad2, Shield, Swords, Timer, Trophy} from 'lucide-react';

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

function medalIcon(medal) {
  const keys = [medal?.icon, medal?.kind, medal?.id, medal?.game]
    .filter(Boolean)
    .map(value => String(value).toLowerCase());
  for (const key of keys) {
    if (ICON_MAP[key]) return ICON_MAP[key];
    for (const [token, Icon] of Object.entries(ICON_MAP)) {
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
