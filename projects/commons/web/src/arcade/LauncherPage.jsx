import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Check,
  ChevronRight,
  Copy,
  Crosshair,
  ExternalLink,
  House,
  Lock,
  Moon,
  Rocket,
  Shield,
  Sliders,
  Sun,
  Zap,
} from 'lucide-react';
import { registerPageAgent } from '@/components/ui/agent';
import PortalLogo from './PortalLogo';
import ArcadeSubNav from './ArcadeSubNav';
import { ArcadeAccount, SignedOutGate } from './ArcadeSignIn.jsx';
import ModeArt from './ModeArt';
import { useArcadeCovers } from './guestCatalog';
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
    note: 'User-level install — zero admin prompts.',
  },
  macos: {
    label: 'macOS',
    registerCmd: 'python3 sdk/cozy_launcher.py register',
    statusCmd: 'python3 sdk/cozy_launcher.py status',
    note: 'Installs cleanly in ~/Applications — zero sudo.',
  },
  linux: {
    label: 'Linux',
    registerCmd: 'python3 sdk/cozy_launcher.py register',
    statusCmd: 'python3 sdk/cozy_launcher.py status',
    note: 'Adds a user-level desktop entry for one-click launch.',
  },
};

const PRESET_CARDS = [
  { id: 'balanced_crisp', title: 'Balanced Crisp', meta: '3.0 sens · 90 FOV · 144 FPS', values: FPS_CONTROL_PRESETS[0].values },
  { id: 'low_sens_tac', title: 'Low-Sens Tac', meta: '1.8 sens · 95 FOV · 240 FPS', values: FPS_CONTROL_PRESETS[1].values },
  { id: 'classic_cod4', title: 'Classic CoD4', meta: '4.5 sens · 80 FOV · 125 FPS', values: FPS_CONTROL_PRESETS[2].values },
  { id: 'ingame', title: 'In-Game Default', meta: 'Use each game’s own config', values: FPS_CONTROL_PRESETS[3].values },
];

const SUPPORTED_GAMES = [
  {
    id: 'h1',
    name: 'MWR',
    lobbyTo: '/arcade/h1',
    tags: ['Cozy Launcher', 'Private Bots & Friends'],
    summary: 'Host private friends & bots matches straight from Cozy Commons with your own Steam install.',
    meta: 'PC · FPS · 2016',
    releaseUrl: 'https://github.com/cozycommons/h1-mod/releases/tag/v2.1.1-cozy.1',
    storeUrl: 'https://store.steampowered.com/app/393100/',
  },
];

function CozyLauncherEmblem() {
  return (
    <svg className="launcher-emblem" viewBox="0 0 80 56" width="160" height="112" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#07182c" d="M8 6h64v38H8z" />
      <path fill="#1b436e" d="M10 8h60v34H10z" />
      <path fill="#0b223d" d="M13 11h54v28H13z" />
      {/* Glowing screen grid & radar */}
      <path fill="#143a5e" d="M15 13h50v24H15z" />
      <path fill="#22d3ee" d="M22 19h14v2H22zm0 5h10v2H22zm0 5h18v2H22z" />
      <path fill="#34d399" d="M46 17h12v14H46z" />
      <path fill="#052e16" d="M48 19h8v10h-8z" />
      <path fill="#6ee7b7" d="M51 21h2v6h-2zm-2 2h6v2h-6z" />
      {/* Monitor stand */}
      <path fill="#335b85" d="M33 44h14v4H33z" />
      <path fill="#67a6df" d="M25 48h30v3H25z" />
      {/* Floating golden launch spark */}
      <path fill="#ffdd69" d="M62 2h3v3h-3zm-3 3h9v2h-9zm3 2h3v3h-3z" />
    </svg>
  );
}

function activePresetId(c) {
  if (!c.apply) return 'ingame';
  const match = PRESET_CARDS.find(
    (p) =>
      p.values.apply &&
      Number(c.sensitivity) === p.values.sensitivity &&
      Number(c.fov) === p.values.fov &&
      Number(c.fps_cap) === p.values.fps_cap &&
      c.ads_mode === p.values.ads_mode,
  );
  return match ? match.id : 'custom';
}

export default function LauncherPage() {
  const [theme, setTheme] = useState(savedArcadeTheme);
  const coverOf = useArcadeCovers();
  const [osTab, setOsTab] = useState('windows');
  const [copied, setCopied] = useState('');
  const [fpsControls, setFpsControls] = useState(loadSavedFpsControls);

  useEffect(() => registerPageAgent(), []);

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
  const currentPreset = activePresetId(fpsControls);

  return (
    <main className="arcade" data-theme={theme} data-portal>
      <header className="arcade-bar">
        <a className="arcade-home" href="/"><House size={18} className="arcade-bar-icon" aria-hidden="true" /><span className="arcade-bar-label">Cozy Commons</span></a>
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
              <span className="arcade-bar-label">Light</span>
            </>
          ) : (
            <>
              <Moon size={15} aria-hidden="true" />
              <span className="arcade-bar-label">Dark</span>
            </>
          )}
        </button>
        <ArcadeAccount />
      </header>

      <div className="arcade-portal">
        <ArcadeSubNav active="launcher" />

        {/* Starry Cozy Launcher Hero */}
        <section className="portal-spotlight launcher-hero" aria-labelledby="launcher-setup-title">
          <div className="launcher-hero-art">
            <CozyLauncherEmblem />
            <div className="launcher-steps">
              <span><strong>1</strong> Install once</span>
              <span><strong>2</strong> Pick controls</span>
              <span><strong>3</strong> 1-click play</span>
            </div>
          </div>
          <div className="portal-spot-copy">
            <p className="portal-spot-eyebrow">
              <Rocket size={14} aria-hidden="true" />
              Companion Helper<span className="launcher-systems"> · Windows · macOS · Linux</span>
            </p>
            <h2 id="launcher-setup-title">Cozy Launcher</h2>
            <p className="portal-spot-summary">
              Launch your local PC games straight from Cozy Commons into private friends &amp; bots rooms — one tiny
              setup, zero port forwarding, synced mouse feel.
            </p>
            <div className="launcher-os-tabs" role="group" aria-label="Operating system">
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
            <div className="launcher-cmd-bar">
              <code>{guide.registerCmd}</code>
              <button
                type="button"
                className="launcher-copy-btn"
                onClick={() => copyText('register', guide.registerCmd)}
              >
                {copied === 'register' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                <span>{copied === 'register' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <p className="launcher-hero-foot">
              {guide.note} · Verify anytime with <code>{guide.statusCmd}</code>
            </p>
          </div>
        </section>

        <div className="portal-columns">
          <div className="portal-main">
            <SignedOutGate title="Sign in to host or join rooms" />
            {/* Visual FPS Controls Tuner */}
            <section className="portal-panel" aria-labelledby="launcher-fps-controls-title">
              <h2 id="launcher-fps-controls-title">
                <Sliders aria-hidden="true" />
                FPS Feel &amp; Controls
                <span className="launcher-status-pill" data-active={fpsControls.apply ? 'on' : 'off'}>
                  {fpsControls.apply ? 'Synced on launch' : 'Using in-game config'}
                </span>
              </h2>
              <div className="portal-panel-body" data-testid="launcher-fps-controls">
                {/* Live HUD Readout Strip */}
                <div className="launcher-hud-strip">
                  <div className="launcher-hud-stat">
                    <small>360° Turn</small>
                    <strong>{fpsControls.apply && cm360 ? `${cm360} cm` : 'In-Game'}</strong>
                  </div>
                  <div className="launcher-hud-stat">
                    <small>Sensitivity</small>
                    <strong>{fpsControls.apply ? fpsControls.sensitivity : '—'}</strong>
                  </div>
                  <div className="launcher-hud-stat">
                    <small>Field of View</small>
                    <strong>{fpsControls.apply ? `${fpsControls.fov}°` : '—'}</strong>
                  </div>
                  <div className="launcher-hud-stat">
                    <small>FPS Cap</small>
                    <strong>{fpsControls.apply ? (fpsControls.fps_cap === 0 ? 'Max' : fpsControls.fps_cap) : '—'}</strong>
                  </div>
                  <div className="launcher-hud-stat">
                    <small>Aim (RMB)</small>
                    <strong>
                      {!fpsControls.apply
                        ? '—'
                        : fpsControls.ads_mode === 'hold'
                          ? 'Hold'
                          : fpsControls.ads_mode === 'toggle'
                            ? 'Toggle'
                            : 'Default'}
                    </strong>
                  </div>
                </div>

                {/* Tactile Preset Cards */}
                <div className="launcher-preset-cards" role="group" aria-label="FPS presets">
                  {PRESET_CARDS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className="launcher-preset-card"
                      aria-pressed={currentPreset === p.id}
                      onClick={() => updateFpsControls(p.values)}
                    >
                      <strong>{p.title}</strong>
                      <span>{p.meta}</span>
                    </button>
                  ))}
                </div>

                {fpsControls.apply && (
                  <div className="launcher-tuner">
                    <div className="launcher-slider-row">
                      <label htmlFor="launcher-sens-input">
                        <Crosshair size={14} aria-hidden="true" />
                        <span>Sensitivity</span>
                      </label>
                      <input
                        type="range"
                        min={0.5}
                        max={12}
                        step={0.1}
                        value={Math.min(12, Math.max(0.5, Number(fpsControls.sensitivity) || 3))}
                        onChange={(e) => updateFpsControls({ sensitivity: Number(e.target.value) })}
                        aria-label="Sensitivity slider"
                      />
                      <input
                        id="launcher-sens-input"
                        type="number"
                        min={0.1}
                        max={30}
                        step={0.1}
                        aria-label="Mouse Sensitivity"
                        value={fpsControls.sensitivity}
                        onChange={(e) => updateFpsControls({ sensitivity: Number(e.target.value) })}
                      />
                    </div>

                    <div className="launcher-slider-row">
                      <label htmlFor="launcher-fov-input">
                        <span>Field of View</span>
                      </label>
                      <input
                        type="range"
                        min={65}
                        max={120}
                        step={1}
                        value={Number(fpsControls.fov) || 90}
                        onChange={(e) => updateFpsControls({ fov: Number(e.target.value) })}
                        aria-label="FOV slider"
                      />
                      <input
                        id="launcher-fov-input"
                        type="number"
                        min={65}
                        max={120}
                        step={1}
                        aria-label="Field of View"
                        value={fpsControls.fov}
                        onChange={(e) => updateFpsControls({ fov: Number(e.target.value) })}
                      />
                    </div>

                    <div className="launcher-slider-row">
                      <label htmlFor="launcher-fps-input">
                        <span>FPS Cap</span>
                      </label>
                      <input
                        type="range"
                        min={0}
                        max={300}
                        step={1}
                        value={Number(fpsControls.fps_cap) || 0}
                        onChange={(e) => updateFpsControls({ fps_cap: Number(e.target.value) })}
                        aria-label="FPS cap slider"
                      />
                      <input
                        id="launcher-fps-input"
                        type="number"
                        min={0}
                        max={300}
                        step={1}
                        aria-label="FPS Cap"
                        value={fpsControls.fps_cap}
                        onChange={(e) => updateFpsControls({ fps_cap: Number(e.target.value) })}
                      />
                    </div>

                    <div className="launcher-fine-row">
                      <label className="launcher-inline-field">
                        <span>Mouse DPI</span>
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

                      <label className="launcher-inline-field">
                        <span>Aim Mode</span>
                        <select
                          aria-label="ADS Mode"
                          value={fpsControls.ads_mode}
                          onChange={(e) => updateFpsControls({ ads_mode: e.target.value })}
                        >
                          <option value="unchanged">In-Game Bind</option>
                          <option value="hold">Hold to Aim</option>
                          <option value="toggle">Toggle Aim</option>
                        </select>
                      </label>

                      <div className="launcher-toggles">
                        <button
                          type="button"
                          className="launcher-chip-toggle"
                          aria-pressed={Boolean(fpsControls.raw_mouse)}
                          onClick={() => updateFpsControls({ raw_mouse: !fpsControls.raw_mouse })}
                        >
                          Raw Mouse {fpsControls.raw_mouse ? 'On' : 'Off'}
                        </button>
                        <button
                          type="button"
                          className="launcher-chip-toggle"
                          aria-pressed={Boolean(fpsControls.invert_y)}
                          onClick={() => updateFpsControls({ invert_y: !fpsControls.invert_y })}
                        >
                          Invert Y {fpsControls.invert_y ? 'On' : 'Off'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </section>

            {/* Illustrated Compatible Games Shelf */}
            <section className="portal-panel portal-catalog" aria-labelledby="launcher-games-title">
              <h2 id="launcher-games-title">
                <Rocket aria-hidden="true" />
                Compatible Games <span aria-hidden="true">{SUPPORTED_GAMES.length} game</span>
              </h2>
              <ul className="portal-grid portal-grid--single">
                {SUPPORTED_GAMES.map((game) => (
                  <li key={game.id}>
                    <div className="portal-card launcher-game-card">
                      <Link className="portal-cover" data-mode={game.id} to={game.lobbyTo} aria-label={game.name}>
                        <ModeArt mode={game.id} thumb={coverOf(game.id)} />
                      </Link>
                      <div className="portal-card-head">
                        <strong>{game.name}</strong>
                        <span className="portal-tags">
                          {game.tags.map((tag) => (
                            <span key={tag} className="portal-tag">
                              {tag}
                            </span>
                          ))}
                        </span>
                      </div>
                      <p className="portal-summary">{game.summary}</p>
                      <div className="portal-card-foot">
                        <div className="portal-link-row launcher-card-links">
                          <Link className="portal-cta-btn" to={game.lobbyTo}>
                            Open Lobby <ChevronRight size={14} aria-hidden="true" />
                          </Link>
                          <a href={game.releaseUrl} target="_blank" rel="noreferrer">
                            Pinned Build <ExternalLink size={12} aria-hidden="true" />
                          </a>
                          <a href={game.storeUrl} target="_blank" rel="noreferrer">
                            Steam Store <ExternalLink size={12} aria-hidden="true" />
                          </a>
                        </div>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          </div>

          <aside className="portal-rail">
            <section className="portal-panel" aria-labelledby="launcher-security-title">
              <h2 id="launcher-security-title">
                <Shield aria-hidden="true" />
                Built for Friends
              </h2>
              <div className="portal-panel-body">
                <ul className="launcher-pillars">
                  <li>
                    <Zap size={15} aria-hidden="true" />
                    <div>
                      <strong>Your own PC games</strong>
                      <span>Runs directly from your Steam folder — zero hosted game files.</span>
                    </div>
                  </li>
                  <li>
                    <Lock size={15} aria-hidden="true" />
                    <div>
                      <strong>Private rooms only</strong>
                      <span>Connects through Cozy&apos;s tunnel with no public server browser.</span>
                    </div>
                  </li>
                  <li>
                    <Shield size={15} aria-hidden="true" />
                    <div>
                      <strong>Verified mod builds</strong>
                      <span>Pinned open-source builds with auto-updaters stripped out.</span>
                    </div>
                  </li>
                </ul>
                <details className="portal-details">
                  <summary>Technical details</summary>
                  <p className="portal-launcher-note">
                    Single-use 120s signed launch tickets over <code>cozy-arcade://</code>, SHA-256 binary checks, and
                    owner-only Cozy Fridge sync for personal configs.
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
