import {memo, useState} from 'react';
import {Link} from 'react-router-dom';
import {CheckCircle2, Clock, Play, Save} from 'lucide-react';
import {Badge} from '@/components/ui/badge';
import GameCover from '../GameCover';
import {webBundleHash} from '../playerOrigin.js';
import {rememberGame} from '../recentGames.js';
import {GameLogo} from './GameLogo.jsx';
import {cleanRomTitle, formatPlaytime, shortPlatformLabel} from './profileData.js';

function saveSourceLabel(source) {
  if (source === 'play') return 'Browser';
  if (source === 'device') return 'Device';
  if (source === 'web') return 'Uploaded';
  return null;
}

export const HandheldsSection = memo(function HandheldsSection({handhelds, isMe, handheldInstalled = false, request}) {
  const games = handhelds?.games || [];
  const [launchingId, setLaunchingId] = useState(null);
  const [launchError, setLaunchError] = useState('');
  if (games.length === 0) return null;

  async function launchHandheld(game) {
    if (!request || !game?.id || launchingId) return;
    setLaunchingId(game.id);
    setLaunchError('');
    try {
      const launch = await request('sessions', 'POST', {game: 'handheld'});
      rememberGame('handheld');
      window.location.assign(`${launch.launch_url}#${webBundleHash(launch, game.id)}`);
    } catch (err) {
      setLaunchError(err?.message || 'Could not start handheld game.');
      setLaunchingId(null);
    }
  }

  return <section className="profile-handhelds" aria-labelledby="profile-handhelds">
    <div className="profile-section-head">
      <h2 id="profile-handhelds">Handhelds</h2>
      {isMe && <Link className="profile-section-link" to="/arcade/saves">Open save vault</Link>}
    </div>
    {launchError && <p className="profile-studio-error" role="alert">{launchError}</p>}
    <ul className="profile-cartridges">
      {games.map((game, index) => {
        const title = cleanRomTitle(game.name || game.title || game.file_name);
        const platform = game.platform || shortPlatformLabel(game.platform_slug);
        const platformKey = game.platform_slug || game.platform || 'gba';
        const playSeconds = game.play_seconds ?? (game.play_ms ? Math.floor(game.play_ms / 1000) : 0);
        const playtime = formatPlaytime(playSeconds);
        const gen3 = game.gen3 || game.info || null;
        const trainer = game.trainer || gen3?.trainer || null;
        const inGameClock = formatPlaytime(game.save_play_seconds ?? game.in_game_seconds ?? gen3?.play_seconds ?? 0);
        const saveCount = game.save_count ?? gen3?.save_count ?? null;
        const sourceLabel = saveSourceLabel(game.save_source);
        const canPlay = Boolean(isMe && handheldInstalled && request && game.playable && game.id != null);

        return <li key={game.id || game.rom_sha256 || `${title}-${index}`} className="profile-cartridge" data-platform={String(platformKey).toLowerCase()}>
          <div className="profile-cartridge-top">
            <span className="profile-cartridge-title">
              <GameLogo game={platformKey} size={20} />
              <strong>{title}</strong>
            </span>
            <div className="profile-cartridge-badges">
              {sourceLabel && <Badge variant="muted">{sourceLabel}</Badge>}
              <Badge variant="muted">{platform}</Badge>
              {canPlay && <button
                type="button"
                className="profile-handheld-play"
                disabled={launchingId === game.id}
                onClick={() => launchHandheld(game)}
              >
                <Play size={12} aria-hidden="true" />
                <span>{launchingId === game.id ? 'Starting…' : 'Play'}</span>
              </button>}
            </div>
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
});

export const WorldsSection = memo(function WorldsSection({player, isMe}) {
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
});

export function HandheldsAndWorlds({player, isMe: isMeProp, handheldInstalled = false, request}) {
  const isMe = isMeProp ?? (player?.is_me !== false);
  return <>
    <HandheldsSection handhelds={player?.handhelds} isMe={isMe} handheldInstalled={handheldInstalled} request={request} />
    <WorldsSection player={player} isMe={isMe} />
  </>;
}

export default HandheldsAndWorlds;
