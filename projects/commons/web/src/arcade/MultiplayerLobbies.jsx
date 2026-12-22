import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, Gamepad2, Moon, Rocket, Sliders, Sun, Users } from 'lucide-react';
import PortalLogo from './PortalLogo';
import ArcadeSubNav from './ArcadeSubNav';
import { ArcadeAccount, SignedOutGate } from './ArcadeSignIn.jsx';
import ModeArt from './ModeArt';
import { useArcadeCovers } from './guestCatalog';
import { THEME_KEY, savedArcadeTheme } from './ArcadeSkeleton';
import { computeCmPer360, loadSavedFpsControls } from './fpsControls';
import './arcade.css';

const LAUNCHER_GAMES = [
  {
    id: 'h1',
    title: 'MWR',
    to: '/arcade/h1',
    tags: ['Cozy Launcher', 'Private Bots & Friends'],
    summary:
      'Host private friends & bots matches straight from Cozy Commons using your own local PC install.',
    meta: 'PC · FPS · 2016',
    cta: 'Open lobby',
  },
];

const BROWSER_MULTIPLAYER_GAMES = [
  {
    id: 'halo-ce',
    title: 'Halo: Combat Evolved (OpenCE)',
    to: '/arcade/halo',
    tags: ['Play in Browser', 'Co-op & PvP'],
    summary:
      'Multiplayer System Link with friends and the full 10-mission Campaign right in your browser with cloud saves.',
    meta: 'Xbox · FPS · 2001',
    cta: 'Open Halo lobby',
  },
  {
    id: 'openbf',
    title: 'Star Wars: Battlefront (OpenBF)',
    to: '/arcade/openbf',
    tags: ['Play in Browser', 'AI Bots'],
    summary:
      'Instant Action and online Conquest rooms for up to 8 players across both eras with AI bots and cloud saves.',
    meta: 'Xbox · Shooter · 2004',
    cta: 'Open Battlefront lobby',
  },
  {
    id: 'bo1',
    title: 'Call of Duty: Black Ops (BO1)',
    to: '/arcade/bo1',
    tags: ['WebGPU · Fridge', 'Native Windows'],
    summary:
      'Zombies (4P) and Multiplayer (18P) over System Link with Cozy Fridge streaming, browser WebGPU, or native Windows.',
    meta: 'Xbox 360 · FPS · 2010',
    cta: 'Open BO1 lobby',
  },
  {
    id: 'mw2',
    title: 'Call of Duty: Modern Warfare 3',
    to: '/arcade?game=mw2',
    tags: ['Play in Browser', 'Bots'],
    summary:
      'Dome, Seatown and Hardhat against bots or friends, streamed from your own game folder or Cozy Fridge. Modern Warfare 2 maps also load if you add the files from your own PC copy.',
    meta: 'PC · FPS · 2011',
    cta: 'Open game',
  },
];

const SERVER_GAMES = [
  {
    id: 'minecraft-beta',
    title: 'Minecraft Beta 1.7.3',
    to: '/arcade/minecraft',
    tags: ['Friends Server', 'Allowlisted'],
    summary:
      'Classic Beta 1.7.3 survival with Cozy Commons allowlist and instant scale-to-zero hibernation.',
    meta: 'PC · Survival · 2011',
    cta: 'Open server page',
  },
];

function LobbyCard({ entry, thumb }) {
  return (
    <li>
      <Link className="portal-card" to={entry.to} aria-label={entry.title}>
        <span className="portal-cover" data-mode={entry.id}>
          <ModeArt mode={entry.id} thumb={thumb} />
        </span>
        <span className="portal-card-head">
          <strong>{entry.title}</strong>
          <span className="portal-tags">
            {entry.tags.map((tag) => (
              <span key={tag} className="portal-tag">
                {tag}
              </span>
            ))}
          </span>
        </span>
        <span className="portal-summary">{entry.summary}</span>
        <span className="portal-card-foot">
          <span>{entry.meta}</span>
          <span>
            {entry.cta} <ChevronRight size={14} aria-hidden="true" />
          </span>
        </span>
      </Link>
    </li>
  );
}

export default function MultiplayerLobbies() {
  const [theme, setTheme] = useState(savedArcadeTheme);
  const coverOf = useArcadeCovers();
  const fps = loadSavedFpsControls();
  const cm360 = computeCmPer360(fps.dpi, fps.sensitivity);

  const toggleTheme = () => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      try {
        window.localStorage.setItem(THEME_KEY, next);
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  return (
    <main className="arcade" data-theme={theme} data-portal>
      <header className="arcade-bar">
        <a className="arcade-home" href="/">
          Cozy Commons
        </a>
        <h1>
          <Link to="/arcade">
            <PortalLogo />
          </Link>
        </h1>
        <button
          type="button"
          className="arcade-theme-toggle"
          aria-pressed={theme === 'light'}
          onClick={toggleTheme}
          title={theme === 'dark' ? 'Switch to light daylight skyline' : 'Switch to dark starfall skyline'}
        >
          {theme === 'dark' ? (
            <>
              <Sun size={15} aria-hidden="true" />
              Light
            </>
          ) : (
            <>
              <Moon size={15} aria-hidden="true" />
              Dark
            </>
          )}
        </button>
        <ArcadeAccount />
      </header>

      <div className="arcade-portal">
        <ArcadeSubNav active="lobbies" />

        <div className="portal-columns">
          <div className="portal-main">
            <SignedOutGate title="Sign in to play with friends" />
            <section className="portal-panel portal-catalog" aria-labelledby="lobbies-pc-tunnel">
              <h2 id="lobbies-pc-tunnel">
                <Rocket />
                Cozy Launcher Games <span aria-hidden="true">{LAUNCHER_GAMES.length} game</span>
              </h2>
              <ul className={LAUNCHER_GAMES.length === 1 ? 'portal-grid portal-grid--single' : 'portal-grid'}>
                {LAUNCHER_GAMES.map((entry) => (
                  <LobbyCard key={entry.id} entry={entry} thumb={coverOf(entry.id)} />
                ))}
              </ul>
            </section>

            <section className="portal-panel portal-catalog" aria-labelledby="lobbies-browser-mp">
              <h2 id="lobbies-browser-mp">
                <Gamepad2 />
                Play in Browser <span aria-hidden="true">{BROWSER_MULTIPLAYER_GAMES.length} games</span>
              </h2>
              <ul className="portal-grid">
                {BROWSER_MULTIPLAYER_GAMES.map((entry) => (
                  <LobbyCard key={entry.id} entry={entry} thumb={coverOf(entry.id)} />
                ))}
              </ul>
            </section>

            <section className="portal-panel portal-catalog" aria-labelledby="lobbies-servers">
              <h2 id="lobbies-servers">
                <Users />
                Friends Servers <span aria-hidden="true">{SERVER_GAMES.length} server</span>
              </h2>
              <ul className="portal-grid portal-grid--single">
                {SERVER_GAMES.map((entry) => (
                  <LobbyCard key={entry.id} entry={entry} thumb={coverOf(entry.id)} />
                ))}
              </ul>
            </section>
          </div>

          <aside className="portal-rail">
            <section className="portal-panel" aria-labelledby="rail-launcher-setup">
              <h2 id="rail-launcher-setup">
                <Rocket />
                Cozy Launcher
              </h2>
              <div className="portal-panel-body">
                <p>
                  Our lightweight companion app lets you launch your local PC games straight from Cozy Commons — private
                  friend rooms, one setup for every game.
                </p>
                <p className="portal-rail-cta">
                  <Link className="portal-cta-btn" to="/arcade/launcher">
                    Set up Cozy Launcher
                  </Link>
                </p>
              </div>
            </section>

            <section className="portal-panel" aria-labelledby="rail-fps-profile">
              <h2 id="rail-fps-profile">
                <Sliders />
                Your FPS Controls
              </h2>
              <div className="portal-panel-body">
                {fps.apply ? (
                  <p>
                    <strong>Synced on launch:</strong> sens <code>{fps.sensitivity}</code>
                    {cm360 ? ` (${cm360} cm/360°)` : ''}, FOV <code>{fps.fov}</code>, ADS{' '}
                    <code>{fps.ads_mode}</code>.
                  </p>
                ) : (
                  <p>
                    Using each game&apos;s own in-game settings. Configure shared sensitivity &amp; FOV on{' '}
                    <Link to="/arcade/launcher">Cozy Launcher</Link>.
                  </p>
                )}
              </div>
            </section>
          </aside>
        </div>
      </div>
    </main>
  );
}
