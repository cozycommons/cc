import React, { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, Copy, ExternalLink, Monitor, Moon, Shield, Sliders, Sun, Terminal } from 'lucide-react';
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
    note: 'Registers HKCU\\Software\\Classes\\cozy-arcade for your user account only — zero admin rights required.',
  },
  macos: {
    label: 'macOS',
    registerCmd: 'python3 sdk/cozy_launcher.py register',
    statusCmd: 'python3 sdk/cozy_launcher.py status',
    note: 'Installs ~/Applications/CozyArcadeLauncher.app for your user account — zero sudo required.',
  },
  linux: {
    label: 'Linux',
    registerCmd: 'python3 sdk/cozy_launcher.py register',
    statusCmd: 'python3 sdk/cozy_launcher.py status',
    note: 'Writes ~/.local/share/applications/cozy-arcade-launcher.desktop and binds x-scheme-handler/cozy-arcade.',
  },
};

const SUPPORTED_GAMES = [
  {
    id: 'h1',
    name: 'Call of Duty: Modern Warfare Remastered (H1)',
    lobbyTo: '/arcade/h1',
    runtime: 'cozycommons/h1-mod v2.1.1-cozy.1 (GPL-3.0)',
    releaseUrl: 'https://github.com/cozycommons/h1-mod/releases/tag/v2.1.1-cozy.1',
    storeUrl: 'https://store.steampowered.com/app/393100/',
    transport: 'cozy-tunnel UDP 27016 (sv_lanOnly 1)',
    sha256Short: '0776896e…992ff1',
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
                <Terminal />
                1-Time Cozy Arcade Launcher Setup (<code>cozy-arcade://</code>)
              </h2>
              <div className="portal-panel-body">
                <p>
                  Register one lightweight helper on your computer so Cozy Commons can launch native PC games with 1
                  click — no port forwarding, no terminal copy-paste during game night, and one helper works across
                  future games.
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
                    <span>{copied === 'register' ? 'Copied' : 'Copy register'}</span>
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
                    <span>{copied === 'status' ? 'Copied' : 'Copy status'}</span>
                  </button>
                </div>
              </div>
            </section>

            <section className="portal-panel" aria-labelledby="launcher-fps-controls-title">
              <h2 id="launcher-fps-controls-title">
                <Sliders />
                Shared FPS Sensitivity &amp; Controls
              </h2>
              <div className="portal-panel-body" data-testid="launcher-fps-controls">
                <p>
                  Configure once here and every supported FPS lobby (starting with Modern Warfare Remastered) uses
                  these exact settings on 1-Click launch. Uses standard CoD/Quake <code>m_yaw 0.022</code> scaling.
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
                  <span>
                    Apply Cozy FPS controls on 1-Click launch (off = keep each game&apos;s own in-game config)
                  </span>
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
                      <span>FOV (cg_fov)</span>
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
                      <span>ADS Mode (MOUSE2)</span>
                      <select
                        aria-label="ADS Mode"
                        value={fpsControls.ads_mode}
                        onChange={(e) => updateFpsControls({ ads_mode: e.target.value })}
                      >
                        <option value="unchanged">Keep In-Game Bind</option>
                        <option value="hold">Hold ADS (+speed_throw)</option>
                        <option value="toggle">Toggle ADS (toggleads_throw)</option>
                      </select>
                    </label>
                    <label className="portal-check-row">
                      <input
                        type="checkbox"
                        checked={Boolean(fpsControls.raw_mouse)}
                        onChange={(e) => updateFpsControls({ raw_mouse: e.target.checked })}
                      />
                      <span>Raw Mouse (zero acceleration / smoothing)</span>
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
                <Monitor />
                Supported Native Games
              </h2>
              <div className="portal-panel-body">
                {SUPPORTED_GAMES.map((game) => (
                  <div key={game.id} className="portal-game-row">
                    <div>
                      <strong>{game.name}</strong>
                      <p className="portal-launcher-note">
                        Runtime: <code>{game.runtime}</code> · SHA-256 <code>{game.sha256Short}</code> ·{' '}
                        {game.transport}
                      </p>
                      <div className="portal-link-row">
                        <Link className="portal-cta-btn" to={game.lobbyTo}>
                          Open Waiting Room
                        </Link>
                        <a href={game.releaseUrl} target="_blank" rel="noreferrer">
                          Pinned Release <ExternalLink size={12} aria-hidden="true" />
                        </a>
                        <a href={game.storeUrl} target="_blank" rel="noreferrer">
                          Official Steam Store <ExternalLink size={12} aria-hidden="true" />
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
                Security &amp; BYO Rules
              </h2>
              <div className="portal-panel-body">
                <ul className="portal-bullet-list">
                  <li>
                    <strong>Pinned SHA-256 builds:</strong> Refuses to run unverified binaries; remote auto-updaters
                    are stripped out.
                  </li>
                  <li>
                    <strong>Single-use launch tickets:</strong> The <code>cozy-arcade://</code> link carries a
                    120-second signed ticket — never your room password.
                  </li>
                  <li>
                    <strong>Zero asset hosting:</strong> Steam owns the 60 GB base game locally; Cozy Fridge stores
                    only tiny owner-only saves &amp; configs.
                  </li>
                  <li>
                    <strong>Private tunnel only:</strong> Traffic runs over <code>cozy-tunnel</code> UDP loopback
                    with zero public server browser listing.
                  </li>
                </ul>
              </div>
            </section>
          </aside>
        </div>
      </div>
    </main>
  );
}
