import React, { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, Copy, ExternalLink, Moon, Rocket, Shield, Sliders, Sun } from 'lucide-react';
import PortalLogo from './PortalLogo';
import ArcadeSubNav from './ArcadeSubNav';
import { THEME_KEY, savedArcadeTheme } from './ArcadeSkeleton';
import {
  FPS_CONTROL_PRESETS,
  computeCmPer360,
  loadSavedFpsControls,
  saveFpsControls,
} from './fpsControls';
import './arcade.css';

const OS_GUIDES = {
  windows: {
    label: 'Windows',
    registerCmd: 'python sdk/cozy_launcher.py register',
    statusCmd: 'python sdk/cozy_launcher.py status',
    note: 'Installs for your user account only — no admin prompt needed.',
  },
  macos: {
    label: 'macOS',
    registerCmd: 'python3 sdk/cozy_launcher.py register',
    statusCmd: 'python3 sdk/cozy_launcher.py status',
    note: 'Installs a user-level Cozy Launcher helper in ~/Applications — no sudo needed.',
  },
  linux: {
    label: 'Linux',
    registerCmd: 'python3 sdk/cozy_launcher.py register',
    statusCmd: 'python3 sdk/cozy_launcher.py status',
    note: 'Adds a user-level Cozy Launcher desktop entry for one-click browser handoff.',
  },
};

const SUPPORTED_GAMES = [
  {
    id: 'h1',
    name: 'Modern Warfare (H1)',
    lobbyTo: '/arcade/h1',
    summary: 'Private friends & bots lobbies using your own Steam install.',
    releaseUrl: 'https://github.com/cozycommons/h1-mod/releases/tag/v2.1.1-cozy.1',
    storeUrl: 'https://store.steampowered.com/app/393100/',
  },
];

export default function LauncherPage() {
  const [theme, setTheme] = useState(savedArcadeTheme);
  const [osTab, setOsTab] = useState('windows');
  const [copied, setCopied] = useState('');
  const [fpsControls, setFpsControls] = useState(loadSavedFpsControls);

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

  const updateFpsControls = useCallback((patch) => {
    setFpsControls((prev) => {
      const next = { ...prev, ...patch };
      saveFpsControls(next);
      return next;
    });
  }, []);

  const copyText = async (key, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied(''), 2000);
    } catch {
      setCopied('');
    }
  };

  const guide = OS_GUIDES[osTab];
  const cm360 = computeCmPer360(fpsControls.dpi, fpsControls.sensitivity);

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
        <ArcadeSubNav active="launcher" />

        <div className="portal-columns">
          <div className="portal-main">
            <section className="portal-panel" aria-labelledby="launcher-setup-title">
              <h2 id="launcher-setup-title">
                <Rocket />
                Cozy Launcher — 1-Time Setup
              </h2>
              <div className="portal-panel-body">
                <p>
                  <strong>Cozy Launcher</strong> is Cozy Commons&apos; lightweight companion helper. Set it up once and
                  any compatible PC game launches straight from your browser into a private friends room — no port
                  forwarding or manual commands during game night.
                </p>
                <div className="portal-filter-bar portal-filter-bar--inline" role="group" aria-label="Operating system">
                  {Object.entries(OS_GUIDES).map(([key, item]) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={osTab === key}
                      onClick={() => setOsTab(key)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <p className="portal-launcher-note">{guide.note}</p>
                <div className="portal-code-row">
                  <pre>{guide.registerCmd}</pre>
                  <button
                    type="button"
                    className="portal-cta-btn"
                    onClick={() => copyText('register', guide.registerCmd)}
                  >
                    {copied === 'register' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                    <span>{copied === 'register' ? 'Copied' : 'Copy install'}</span>
                  </button>
                </div>
                <div className="portal-code-row">
                  <pre>{guide.statusCmd}</pre>
                  <button
                    type="button"
                    className="portal-cta-btn"
                    onClick={() => copyText('status', guide.statusCmd)}
                  >
                    {copied === 'status' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                    <span>{copied === 'status' ? 'Copied' : 'Copy check'}</span>
                  </button>
                </div>
              </div>
            </section>

            <section className="portal-panel" aria-labelledby="launcher-fps-controls-title">
              <h2 id="launcher-fps-controls-title">
                <Sliders />
                Shared FPS Controls &amp; Sensitivity
              </h2>
              <div className="portal-panel-body" data-testid="launcher-fps-controls">
                <p>
                  Dial in your mouse feel once here and Cozy Launcher carries it into supported FPS lobbies
                  automatically.
                </p>
                <div className="portal-filter-bar portal-filter-bar--inline" role="group" aria-label="FPS presets">
                  {FPS_CONTROL_PRESETS.map((p) => (
                    <button key={p.id} type="button" onClick={() => updateFpsControls(p.values)}>
                      {p.label}
                    </button>
                  ))}
                </div>
                <label className="portal-check-row">
                  <input
                    type="checkbox"
                    checked={Boolean(fpsControls.apply)}
                    onChange={(e) => updateFpsControls({ apply: e.target.checked })}
                  />
                  <span>Apply my Cozy Launcher FPS controls when launching (off = keep in-game settings)</span>
                </label>

                {fpsControls.apply && (
                  <div className="portal-form-grid">
                    <label>
                      <span>Mouse DPI (cm/360° helper)</span>
                      <input
                        type="number"
                        min={100}
                        max={25600}
                        step={50}
                        aria-label="Mouse DPI"
                        value={fpsControls.dpi}
                        onChange={(e) => updateFpsControls({ dpi: Number(e.target.value) })}
                      />
                    </label>
                    <label>
                      <span>Sensitivity {cm360 ? `(${cm360} cm/360°)` : ''}</span>
                      <input
                        type="number"
                        min={0.1}
                        max={30}
                        step={0.1}
                        aria-label="Mouse Sensitivity"
                        value={fpsControls.sensitivity}
                        onChange={(e) => updateFpsControls({ sensitivity: Number(e.target.value) })}
                      />
                    </label>
                    <label>
                      <span>Field of View</span>
                      <input
                        type="number"
                        min={65}
                        max={120}
                        step={1}
                        aria-label="Field of View"
                        value={fpsControls.fov}
                        onChange={(e) => updateFpsControls({ fov: Number(e.target.value) })}
                      />
                    </label>
                    <label>
                      <span>FPS Cap (0 = uncapped)</span>
                      <input
                        type="number"
                        min={0}
                        max={300}
                        step={1}
                        aria-label="FPS Cap"
                        value={fpsControls.fps_cap}
                        onChange={(e) => updateFpsControls({ fps_cap: Number(e.target.value) })}
                      />
                    </label>
                    <label>
                      <span>Aim Mode (Right Click)</span>
                      <select
                        aria-label="ADS Mode"
                        value={fpsControls.ads_mode}
                        onChange={(e) => updateFpsControls({ ads_mode: e.target.value })}
                      >
                        <option value="unchanged">Keep In-Game Bind</option>
                        <option value="hold">Hold to Aim</option>
                        <option value="toggle">Toggle Aim</option>
                      </select>
                    </label>
                    <label className="portal-check-row">
                      <input
                        type="checkbox"
                        checked={Boolean(fpsControls.raw_mouse)}
                        onChange={(e) => updateFpsControls({ raw_mouse: e.target.checked })}
                      />
                      <span>Raw Mouse (no acceleration)</span>
                    </label>
                    <label className="portal-check-row">
                      <input
                        type="checkbox"
                        checked={Boolean(fpsControls.invert_y)}
                        onChange={(e) => updateFpsControls({ invert_y: e.target.checked })}
                      />
                      <span>Invert Y-Axis</span>
                    </label>
                  </div>
                )}
              </div>
            </section>

            <section className="portal-panel" aria-labelledby="launcher-games-title">
              <h2 id="launcher-games-title">
                <Rocket />
                Compatible Games
              </h2>
              <div className="portal-panel-body">
                {SUPPORTED_GAMES.map((game) => (
                  <div key={game.id} className="portal-game-row">
                    <div>
                      <strong>{game.name}</strong>
                      <p className="portal-launcher-note">{game.summary}</p>
                      <div className="portal-link-row">
                        <Link className="portal-cta-btn" to={game.lobbyTo}>
                          Open Lobby
                        </Link>
                        <a href={game.releaseUrl} target="_blank" rel="noreferrer">
                          Pinned Mod Build <ExternalLink size={12} aria-hidden="true" />
                        </a>
                        <a href={game.storeUrl} target="_blank" rel="noreferrer">
                          Steam Store <ExternalLink size={12} aria-hidden="true" />
                        </a>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>

          <aside className="portal-rail">
            <section className="portal-panel" aria-labelledby="launcher-security-title">
              <h2 id="launcher-security-title">
                <Shield />
                How Cozy Launcher Works
              </h2>
              <div className="portal-panel-body">
                <ul className="portal-bullet-list">
                  <li>
                    <strong>Bring your own games:</strong> Runs directly against your own Steam/PC install. Cozy
                    Commons never hosts game files.
                  </li>
                  <li>
                    <strong>Private rooms only:</strong> Friends connect directly through Cozy&apos;s private tunnel —
                    no public server browser and no router setup.
                  </li>
                  <li>
                    <strong>Verified builds:</strong> Checks every mod binary before launch with remote auto-updaters
                    disabled.
                  </li>
                </ul>
                <details className="portal-details">
                  <summary>Technical &amp; security details</summary>
                  <p className="portal-launcher-note">
                    Uses single-use 120s signed launch tickets over <code>cozy-arcade://</code> (passwords never appear
                    in URLs), SHA-256 verification against pinned Cozy Commons releases, and owner-only Cozy Fridge
                    sync for personal configs.
                  </p>
                </details>
              </div>
            </section>
          </aside>
        </div>
      </div>
    </main>
  );
}
