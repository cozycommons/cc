import {Link} from 'react-router-dom';
import {CheckCircle2, Clock, Save} from 'lucide-react';
import {Badge} from '@/components/ui/badge';
import GameCover from '../GameCover';
import {GameLogo} from './GameLogo.jsx';
import {formatPlaytime} from './profileData.js';

function cleanCartridgeName(game) {
  if (game.name) return game.name;
  if (game.title) return game.title;
  const raw = String(game.file_name || 'Handheld game');
  return raw.replace(/\.(gba|gbc|gb|sav|srm|zip)$/i, '').replace(/[_-]+/g, ' ').trim();
}

function platformLabel(raw) {
  const value = String(raw || 'GBA').trim();
  if (value.length <= 4) return value.toUpperCase();
  return value;
}

export function HandheldsSection({handhelds, isMe}) {
  const games = handhelds?.games || [];
  if (games.length === 0) return null;

  return <section className="profile-handhelds" aria-labelledby="profile-handhelds">
    <div className="profile-section-head">
      <h2 id="profile-handhelds">Handhelds</h2>
      {isMe && <Link className="profile-section-link" to="/arcade/saves">Open save vault</Link>}
    </div>
    <ul className="profile-cartridges">
      {games.map((game, index) => {
        const title = cleanCartridgeName(game);
        const platform = platformLabel(game.platform);
        const playSeconds = game.play_seconds ?? (game.play_ms ? Math.floor(game.play_ms / 1000) : 0);
        const playtime = formatPlaytime(playSeconds);
        const gen3 = game.gen3 || game.info || null;
        const trainer = game.trainer || gen3?.trainer || null;
        const inGameClock = formatPlaytime(game.save_play_seconds ?? game.in_game_seconds ?? gen3?.play_seconds ?? 0);
        const saveCount = game.save_count ?? gen3?.save_count ?? null;

        return <li key={game.id || game.rom_sha256 || `${title}-${index}`} className="profile-cartridge" data-platform={platform.toLowerCase()}>
          <div className="profile-cartridge-top">
            <span className="profile-cartridge-title">
              <GameLogo game={game.platform || 'gba'} size={20} />
              <strong>{title}</strong>
            </span>
            <Badge variant="muted">{platform}</Badge>
          </div>
          {playtime && <p className="profile-cartridge-meta">
            <Clock size={14} aria-hidden="true" />
            <span>{playtime} played</span>
          </p>}
          {trainer && <div className="profile-trainer-card">
            <GameLogo game="pokemon" size={18} />
            <span className="profile-trainer-name">Trainer {trainer}</span>
            {inGameClock && <span className="profile-trainer-stat">{inGameClock}</span>}
            {saveCount != null && <span className="profile-trainer-stat">
              <Save size={13} aria-hidden="true" />
              {saveCount.toLocaleString('en-US')} {saveCount === 1 ? 'save' : 'saves'}
            </span>}
          </div>}
        </li>;
      })}
    </ul>
  </section>;
}

export function WorldsSection({player, isMe}) {
  const minecraft = player?.worlds?.minecraft?.linked ? player.worlds.minecraft : null;
  const hasCharacterService = Boolean(
    isMe && (player?.worlds?.has_character_service || player?.has_character_service),
  );
  if (!minecraft && !hasCharacterService) return null;

  return <section className="profile-worlds" aria-labelledby="profile-worlds">
    <h2 id="profile-worlds">Worlds</h2>
    <div className="profile-worlds-grid">
      {minecraft && <div className="profile-world-card" data-world="minecraft">
        <div className="profile-world-thumb" aria-hidden="true">
          <GameCover game={{id: 'minecraft-beta'}} />
        </div>
        <div className="profile-world-body">
          <h3>Minecraft Beta 1.7.3</h3>
          <div className="profile-world-meta">
            <p className="profile-world-ign">{minecraft.ign || minecraft.username}</p>
            {minecraft.verified !== false && <Badge variant="secondary">
              <CheckCircle2 size={12} aria-hidden="true" />
              Mojang verified
            </Badge>}
          </div>
        </div>
        <Link className="profile-world-link" to="/arcade/minecraft">Open Minecraft</Link>
      </div>}

      {hasCharacterService && <div className="profile-world-card" data-world="character">
        <div className="profile-world-thumb" aria-hidden="true">
          <GameCover game={{id: 'restaurant-city'}} />
        </div>
        <div className="profile-world-body">
          <h3>Restaurant City</h3>
          <p className="profile-world-ign">
            {player.character_url ? 'Change outfits in-game to update your portrait' : 'Dress a character to show on your card'}
          </p>
        </div>
        <Link className="profile-world-link" to="/arcade">Open Arcade</Link>
      </div>}
    </div>
  </section>;
}

export function HandheldsAndWorlds({player, isMe: isMeProp}) {
  const isMe = isMeProp ?? (player?.is_me !== false);
  return <>
    <HandheldsSection handhelds={player?.handhelds} isMe={isMe} />
    <WorldsSection player={player} isMe={isMe} />
  </>;
}

export default HandheldsAndWorlds;
