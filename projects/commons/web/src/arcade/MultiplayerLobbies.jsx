import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, Gamepad2, Monitor, Moon, Shield, Sun, Users } from 'lucide-react';
import PortalLogo from './PortalLogo';
import ArcadeSubNav from './ArcadeSubNav';
import ModeArt from './ModeArt';
import { THEME_KEY, savedArcadeTheme } from './ArcadeSkeleton';
import { computeCmPer360, loadSavedFpsControls } from './fpsControls';
import './arcade.css';

const PC_TUNNEL_GAMES = [
  {
    id: 'h1',
    title: 'Call of Duty: Modern Warfare Remastered (H1)',
    to: '/arcade/h1',
    tags: ['1-Click Launch', 'BYO Steam', 'Bots'],
    summary:
      'Private friends & bots lobbies over cozy-tunnel (UDP 27016, zero port forwarding) using our pinned GPL-3.0 H1-Mod build.',
    meta: 'PC · FPS · 2016',
    cta: 'Open MWR lobby',
  },
];

const BROWSER_MULTIPLAYER_GAMES = [
  {
    id: 'halo-ce',
    title: 'Halo: Combat Evolved (OpenCE)',
    to: '/arcade/halo',
    playTo: '/arcade/halo?play=1',
    tags: ['Browser', 'WebGL 2', 'Co-op & PvP'],
    summary:
      'Multiplayer System Link with friends and the full 10-mission Campaign right in your browser with cloud saves.',
    meta: 'Xbox · FPS · 2001',
    cta: 'Open Halo lobby',
  },
  {
    id: 'openbf',
    title: 'Star Wars: Battlefront (OpenBF)',
    to: '/arcade/openbf',
    playTo: '/arcade/openbf?play=1',
    tags: ['Browser', 'WebGPU', 'AI Bots'],
    summary:
      'Instant Action and online Conquest rooms for up to 8 players across both eras with AI bots and cloud saves.',
    meta: 'Xbox · Shooter · 2004',
    cta: 'Open Battlefront lobby',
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

function LobbyCard({ entry }) {
  return (
    <li>
      <Link className="portal-card" to={entry.to} aria-label={entry.title}>
        <span className="portal-cover" data-mode={entry.id}>
          <ModeArt mode={entry.id} />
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
      </header>

      <div className="arcade-portal">
        <ArcadeSubNav active="lobbies" />

        <div className="portal-columns">
          <div className="portal-main">
            <section className="portal-panel portal-catalog" aria-labelledby="lobbies-pc-tunnel">
              <h2 id="lobbies-pc-tunnel">
                <Monitor />
                PC &amp; Tunnel Lobbies <span aria-hidden="true">{PC_TUNNEL_GAMES.length} game</span>
              </h2>
              <ul className={PC_TUNNEL_GAMES.length === 1 ? 'portal-grid portal-grid--single' : 'portal-grid'}>
                {PC_TUNNEL_GAMES.map((entry) => (
                  <LobbyCard key={entry.id} entry={entry} />
                ))}
              </ul>
            </section>

            <section className="portal-panel portal-catalog" aria-labelledby="lobbies-browser-mp">
              <h2 id="lobbies-browser-mp">
                <Gamepad2 />
                Browser Multiplayer Lobbies <span aria-hidden="true">{BROWSER_MULTIPLAYER_GAMES.length} games</span>
              </h2>
              <ul className="portal-grid">
                {BROWSER_MULTIPLAYER_GAMES.map((entry) => (
                  <LobbyCard key={entry.id} entry={entry} />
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
                  <LobbyCard key={entry.id} entry={entry} />
                ))}
              </ul>
            </section>
          </div>

          <aside className="portal-rail">
            <section className="portal-panel" aria-labelledby="rail-launcher-setup">
              <h2 id="rail-launcher-setup">
                <Monitor />
                1-Click PC Launcher
              </h2>
              <div className="portal-panel-body">
                <p>
                  One cross-platform helper (<code>cozy-arcade://</code>) handles all native PC &amp; tunnel games —
                  zero port forwarding, SHA-256 verified builds, no admin required.
                </p>
                <p className="portal-rail-cta">
                  <Link className="portal-cta-btn" to="/arcade/launcher">
                    Open Launcher &amp; Controls
                  </Link>
                </p>
              </div>
            </section>

            <section className="portal-panel" aria-labelledby="rail-fps-profile">
              <h2 id="rail-fps-profile">
                <Shield />
                Your FPS Profile
              </h2>
              <div className="portal-panel-body">
                {fps.apply ? (
                  <p>
                    <strong>Active on 1-Click launch:</strong> sens <code>{fps.sensitivity}</code>
                    {cm360 ? ` (${cm360} cm/360°)` : ''}, FOV <code>{fps.fov}</code>, ADS{' '}
                    <code>{fps.ads_mode}</code>.
                  </p>
                ) : (
                  <p>
                    Currently using each game&apos;s own in-game settings. Turn on a shared FPS profile on the{' '}
                    <Link to="/arcade/launcher">Launcher &amp; Controls</Link> page.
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
