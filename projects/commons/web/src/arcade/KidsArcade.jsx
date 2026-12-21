import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {Home, Lock, Snowflake, Volume2, VolumeX, X} from 'lucide-react';
import {useSupabase} from '../contexts/SupabaseContext';
import {getUrl} from '../api';
import {playerAssetUrl} from './playerOrigin';
import {NO_CONTENT_ORIGIN, openEntry} from '../fridge/fridgeContent.js';
import './kids-arcade.css';

const LOCAL_PREFS_KEY = 'arcade.kids.settings.v1';
const DEFAULT_KIDS_SETTINGS = {
  hidden_ids: [],
  hold_to_exit: true,
  muted: false,
  preset: 'all',
};

export function isKidsGame(game) {
  return String(game?.group || '').trim().toLowerCase() === 'kids';
}

function isKidsFridgeLibrary(item) {
  if (!item) return false;
  const app = String(item.app || '').toLowerCase();
  const label = String(item.label || '').toLowerCase();
  return app === 'arcade-kids' || app === 'kids' || label.startsWith('kids-');
}

function loadLocalPrefs() {
  try {
    const raw = localStorage.getItem(LOCAL_PREFS_KEY);
    if (!raw) return DEFAULT_KIDS_SETTINGS;
    const parsed = JSON.parse(raw);
    return {
      hidden_ids: Array.isArray(parsed.hidden_ids) ? parsed.hidden_ids : [],
      hold_to_exit: typeof parsed.hold_to_exit === 'boolean' ? parsed.hold_to_exit : true,
      muted: Boolean(parsed.muted),
      preset: ['all', 'toddler', 'older'].includes(parsed.preset) ? parsed.preset : 'all',
    };
  } catch {
    return DEFAULT_KIDS_SETTINGS;
  }
}

function saveLocalPrefs(next) {
  try {
    localStorage.setItem(LOCAL_PREFS_KEY, JSON.stringify(next));
  } catch {
    // Ignore restricted storage frames.
  }
}

function tilePalette(id) {
  const palettes = ['#E8F0E8', '#EAE7F2', '#F8EEDC', '#E8EFF5', '#F2EBE2', '#EFE7D8', '#F3E8E2'];
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return palettes[hash % palettes.length];
}

function FallbackArt({kind}) {
  if (kind === 'flash') {
    return <svg viewBox="0 0 320 200" aria-hidden="true">
      <rect width="320" height="200" fill="#F3E8E2" />
      <rect x="74" y="36" width="172" height="128" rx="22" fill="#FFFDF7" stroke="#C9B290" strokeWidth="5" />
      <rect x="94" y="54" width="132" height="74" rx="12" fill="#3B322B" />
      <polygon points="148,74 148,108 178,91" fill="#DFAA4E" />
      <circle cx="116" cy="144" r="7" fill="#D4745E" />
      <circle cx="138" cy="144" r="7" fill="#6B9071" />
    </svg>;
  }
  return <svg viewBox="0 0 320 200" aria-hidden="true">
    <rect width="320" height="200" fill="#EFE7D8" />
    <circle cx="116" cy="84" r="34" fill="#D4745E" />
    <rect x="164" y="54" width="64" height="64" rx="16" fill="#6B9071" />
    <polygon points="160,114 212,172 108,172" fill="#5B82A6" />
  </svg>;
}

function HoldButton({durationMs, requireHold = true, onComplete, className, ariaLabel, children}) {
  const [progress, setProgress] = useState(0);
  const rafRef = useRef(null);
  const startRef = useRef(0);

  const stop = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    setProgress(0);
  }, []);

  useEffect(() => stop, [stop]);

  const start = useCallback((event) => {
    event.preventDefault();
    if (!requireHold) {
      onComplete();
      return;
    }
    startRef.current = performance.now();
    const tick = (now) => {
      const pct = Math.min(1, (now - startRef.current) / durationMs);
      setProgress(pct);
      if (pct >= 1) {
        stop();
        onComplete();
      } else {
        rafRef.current = requestAnimationFrame(tick);
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [durationMs, requireHold, onComplete, stop]);

  const circumference = 113.1;
  return (
    <button
      type="button"
      className={className}
      aria-label={ariaLabel}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !requireHold) {
          e.preventDefault();
          onComplete();
        }
      }}
    >
      <svg className="kids-hold-ring" viewBox="0 0 44 44" aria-hidden="true">
        <circle cx="22" cy="22" r="18" fill="rgba(255,253,247,0.92)" stroke="#D8C7AC" strokeWidth="2.5" />
        <circle
          cx="22"
          cy="22"
          r="18"
          fill="none"
          stroke="#D4745E"
          strokeWidth="4"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - progress)}
          transform="rotate(-90 22 22)"
        />
      </svg>
      {children}
    </button>
  );
}

export default function KidsArcade() {
  const {supabase} = useSupabase();
  const [session, setSession] = useState(undefined);
  const [bundle, setBundle] = useState(null);
  const [fridgeItems, setFridgeItems] = useState([]);
  const [kidsSettings, setKidsSettings] = useState(loadLocalPrefs);
  const [launch, setLaunch] = useState(null);
  const [launching, setLaunching] = useState(false);
  const [parentOpen, setParentOpen] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [notice, setNotice] = useState('');
  const frameRef = useRef(null);

  const api = getUrl().replace(/\/$/, '');
  const guest = session === null;
  const frameSource = launch?.kind === 'web_bundle'
    ? launch.embed_url
    : (launch?.frame || api + '/arcade/frame');
  const frameOrigin = useMemo(() => {
    try {
      return new URL(frameSource, location.href).origin;
    } catch {
      return location.origin;
    }
  }, [frameSource]);

  // Dedicated standalone iPad Home Screen PWA manifest for /arcade/kids
  useEffect(() => {
    const manifest = document.createElement('link');
    manifest.rel = 'manifest';
    manifest.href = '/arcade-kids.webmanifest';
    const icon = document.createElement('link');
    icon.rel = 'apple-touch-icon';
    icon.href = '/arcade-kids-icon.svg';
    const capable = document.createElement('meta');
    capable.name = 'apple-mobile-web-app-capable';
    capable.content = 'yes';
    const appTitle = document.createElement('meta');
    appTitle.name = 'apple-mobile-web-app-title';
    appTitle.content = 'Cozy Kids';
    const prevTitle = document.title;
    document.title = 'Cozy Arcade Kids';
    document.head.append(manifest, icon, capable, appTitle);
    return () => {
      document.title = prevTitle;
      manifest.remove();
      icon.remove();
      capable.remove();
      appTitle.remove();
    };
  }, []);

  const request = useCallback(async (path, method = 'GET', body) => {
    const headers = body === undefined ? {} : {'Content-Type': 'application/json'};
    const isGuestPath = path.startsWith('guest/');
    if (!isGuestPath) {
      const {data} = await supabase.auth.getSession();
      if (!data.session) throw new Error('Sign in to open member games.');
      headers.Authorization = 'Bearer ' + data.session.access_token;
    }
    const endpoint = path.startsWith('/') ? path : '/arcade/' + path;
    const response = await fetch(api + endpoint, {
      method,
      headers,
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      throw new Error(typeof err.detail === 'string' ? err.detail : 'Could not complete request.');
    }
    return response.json();
  }, [api, supabase]);

  useEffect(() => {
    let cancelled = false;
    const receiveSession = (authSession) => {
      if (cancelled) return;
      const value = authSession?.user?.is_anonymous ? null : authSession;
      setSession(value ?? null);
    };
    supabase.auth.getSession().then(({data}) => receiveSession(data.session)).catch(() => receiveSession(null));
    const {data: sub} = supabase.auth.onAuthStateChange((_ev, authSession) => receiveSession(authSession));
    return () => {
      cancelled = true;
      sub?.subscription?.unsubscribe();
    };
  }, [supabase]);

  // Load Kids games catalog + profile-level kids settings + optional Kids Fridge items
  useEffect(() => {
    if (session === undefined) return;
    let cancelled = false;
    (async () => {
      try {
        if (guest) {
          const cat = await request('guest/catalog');
          if (!cancelled) {
            setBundle(cat);
            setFridgeItems([]);
          }
          return;
        }
        const [pkg, prof, fridgeResp] = await Promise.all([
          request('package'),
          request('profile').catch(() => null),
          request('/fridge/library').catch(() => null),
        ]);
        if (cancelled) return;
        setBundle(pkg);
        if (prof?.kids && typeof prof.kids === 'object') {
          const merged = {...DEFAULT_KIDS_SETTINGS, ...prof.kids};
          setKidsSettings(merged);
          saveLocalPrefs(merged);
        }
        const kidsFridge = (fridgeResp?.items || []).filter(isKidsFridgeLibrary);
        setFridgeItems(kidsFridge);
      } catch (err) {
        if (!cancelled) setNotice(err?.message || 'Could not load Cozy Kids shelf.');
      }
    })();
    return () => { cancelled = true; };
  }, [session, guest, request]);

  // Flash/WASM player frame handshake (identical protocol to Arcade.jsx)
  useEffect(() => {
    if (!launch || launch.kind === 'web_bundle') return undefined;
    const send = (message) => frameRef.current?.contentWindow?.postMessage(message, frameOrigin);
    const receive = (event) => {
      if (event.origin !== frameOrigin || event.source !== frameRef.current?.contentWindow) return;
      const {type} = event.data || {};
      if (type === 'arcade-ready') {
        send({type: 'arcade-launch', launch, settings: {sound: !kidsSettings.muted}});
      }
      if (type === 'arcade-error') {
        setNotice('This game paused unexpectedly. Tap another game to continue.');
        setLaunch(null);
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [launch, frameOrigin, kidsSettings.muted]);

  const allKidsGames = useMemo(() => {
    const games = bundle?.games || [];
    return games.filter(isKidsGame);
  }, [bundle]);

  const visibleGames = useMemo(() => {
    const hidden = new Set(kidsSettings.hidden_ids || []);
    return allKidsGames.filter((game) => !hidden.has(game.id));
  }, [allKidsGames, kidsSettings.hidden_ids]);

  const persistKidsSettings = useCallback(async (next) => {
    setKidsSettings(next);
    saveLocalPrefs(next);
    if (guest) return;
    setSavingPrefs(true);
    try {
      const saved = await request('profile/kids', 'PUT', next);
      if (saved && typeof saved === 'object') {
        setKidsSettings({...DEFAULT_KIDS_SETTINGS, ...saved});
        saveLocalPrefs({...DEFAULT_KIDS_SETTINGS, ...saved});
      }
    } catch (err) {
      setNotice(err?.message || 'Saved locally (profile sync failed).');
    } finally {
      setSavingPrefs(false);
    }
  }, [guest, request]);

  const playGame = useCallback(async (game) => {
    if (launching) return;
    setLaunching(true);
    setNotice('');
    try {
      const endpoint = guest ? 'guest/sessions' : 'sessions';
      const next = await request(endpoint, 'POST', {game: game.id});
      if (next?.kind === 'web_bundle' && typeof next.launch_url === 'string') {
        const hash = next.profile_token ? `#profile=${encodeURIComponent(next.profile_token)}` : '';
        setLaunch({
          ...next,
          title: game.title,
          embed_url: `${next.launch_url}${hash}`,
        });
      } else {
        setLaunch({...next, title: game.title});
      }
    } catch (err) {
      setNotice(err?.message || 'Could not start this game right now.');
    } finally {
      setLaunching(false);
    }
  }, [guest, launching, request]);

  const openFridgeItem = useCallback(async (item) => {
    setNotice('');
    const ticket = (libraryId) => request(`/fridge/library/${encodeURIComponent(libraryId)}/ticket`, 'POST', {})
      .then((answer) => answer.base_url);
    try {
      if (!(await openEntry(ticket, item))) setNotice(NO_CONTENT_ORIGIN);
    } catch (err) {
      setNotice(err?.message || 'Could not open this Fridge pack.');
    }
  }, [request]);

  const exitGame = useCallback(() => {
    setLaunch(null);
    setNotice('');
  }, []);

  const toggleHidden = useCallback((gameId) => {
    const current = new Set(kidsSettings.hidden_ids || []);
    if (current.has(gameId)) current.delete(gameId);
    else current.add(gameId);
    void persistKidsSettings({...kidsSettings, hidden_ids: Array.from(current)});
  }, [kidsSettings, persistKidsSettings]);

  return (
    <div className="kids-shell">
      {/* ACTIVE GAME STAGE */}
      {launch && (
        <div className="kids-stage" role="region" aria-label={launch.title || 'Game'}>
          <iframe
            ref={frameRef}
            className="kids-frame"
            title={`${launch.title || launch.game} game`}
            src={frameSource}
            allow="autoplay; fullscreen; gamepad"
          />
          <HoldButton
            durationMs={1800}
            requireHold={kidsSettings.hold_to_exit}
            onComplete={exitGame}
            className="kids-exit-btn"
            ariaLabel={kidsSettings.hold_to_exit ? 'Hold to go back to Cozy Kids' : 'Back to Cozy Kids'}
          >
            <Home size={19} className="kids-exit-glyph" aria-hidden="true" />
            <span className="kids-exit-tip">{kidsSettings.hold_to_exit ? 'Hold' : 'Home'}</span>
          </HoldButton>
        </div>
      )}

      {/* KID-SAFE SHELF */}
      {!launch && (
        <div className="kids-launcher">
          <header className="kids-topbar">
            <div className="kids-brand">
              <img src="/arcade-kids-icon.svg" alt="" width="38" height="38" className="kids-brand-icon" />
              <div>
                <h1 className="kids-title">Cozy Kids</h1>
                <p className="kids-sub">Slow Play &bull; Ad-Free</p>
              </div>
            </div>

            <div className="kids-actions">
              <button
                type="button"
                className="kids-pill"
                aria-label={kidsSettings.muted ? 'Unmute calm sound' : 'Mute sound'}
                onClick={() => void persistKidsSettings({...kidsSettings, muted: !kidsSettings.muted})}
              >
                {kidsSettings.muted ? <VolumeX size={17} aria-hidden="true" /> : <Volume2 size={17} aria-hidden="true" />}
                <span className="kids-hide-sm">{kidsSettings.muted ? 'Muted' : 'Sound'}</span>
              </button>

              <HoldButton
                durationMs={1200}
                requireHold
                onComplete={() => setParentOpen(true)}
                className="kids-parent-hold"
                ariaLabel="Hold for Parents"
              >
                <Lock size={15} className="kids-parent-glyph" aria-hidden="true" />
                <span className="kids-parent-label">Parents</span>
              </HoldButton>
            </div>
          </header>

          {notice && <p className="kids-notice" role="status">{notice}</p>}

          <main className="kids-shelf">
            {visibleGames.length > 0 ? (
              <ul className="kids-grid" aria-label="Kids games">
                {visibleGames.map((game) => {
                  const thumb = playerAssetUrl(game.thumb_url);
                  return (
                    <li key={game.id}>
                      <button
                        type="button"
                        className="kids-card"
                        disabled={launching}
                        onClick={() => void playGame(game)}
                        aria-label={`Play ${game.title}`}
                      >
                        <span className="kids-card-art" style={{background: tilePalette(game.id)}}>
                          {thumb ? <img src={thumb} alt="" /> : <FallbackArt kind={game.kind} />}
                        </span>
                        <span className="kids-card-title">{game.title}</span>
                        {game.description && <span className="kids-card-desc">{game.description}</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="kids-empty">
                <h2>No Kids games on this shelf yet</h2>
                <p>
                  {allKidsGames.length > 0
                    ? 'All Kids games are currently hidden in your profile settings. Hold Parents to turn them back on.'
                    : 'Publish games with group: "Kids" in Cozy Arcade (Flash or HTML5 web_bundle) to populate this shelf.'}
                </p>
              </div>
            )}

            {fridgeItems.length > 0 && (
              <section className="kids-fridge-strip" aria-label="From Cozy Fridge">
                <h2><Snowflake size={16} aria-hidden="true" />From Cozy Fridge</h2>
                <ul className="kids-fridge-list">
                  {fridgeItems.map((item) => (
                    <li key={item.library_id}>
                      <button type="button" className="kids-pill" onClick={() => void openFridgeItem(item)}>
                        {item.label}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </main>
        </div>
      )}

      {/* PARENT CORNER MODAL (ONLY REACHABLE VIA HOLD) */}
      {parentOpen && (
        <div
          className="kids-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Parent Corner"
          onClick={(e) => { if (e.target === e.currentTarget) setParentOpen(false); }}
        >
          <div className="kids-modal">
            <div className="kids-modal-head">
              <h2>Parent Corner</h2>
              <button type="button" className="kids-pill" onClick={() => setParentOpen(false)} aria-label="Close Parent Corner">
                <X size={16} aria-hidden="true" />Done
              </button>
            </div>

            <section className="kids-modal-sec">
              <h3>Profile Settings {savingPrefs ? '· Saving…' : guest ? '· Local only' : '· Synced'}</h3>
              <label className="kids-toggle">
                <span>
                  <strong>Hold-to-Exit Game Lock</strong>
                  <small>Require holding Home for 1.8s so toddlers don&rsquo;t leave mid-game.</small>
                </span>
                <input
                  type="checkbox"
                  checked={kidsSettings.hold_to_exit}
                  onChange={(e) => void persistKidsSettings({...kidsSettings, hold_to_exit: e.target.checked})}
                />
              </label>

              <div className="kids-preset-row" role="group" aria-label="Age preset">
                {[
                  ['all', 'All Kids'],
                  ['toddler', 'Toddler (2–4)'],
                  ['older', 'Older Kids (5+)'],
                ].map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className={'kids-pill' + (kidsSettings.preset === value ? ' active' : '')}
                    aria-pressed={kidsSettings.preset === value}
                    onClick={() => void persistKidsSettings({...kidsSettings, preset: value})}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </section>

            {allKidsGames.length > 0 && (
              <section className="kids-modal-sec">
                <h3>Visible Games on This Profile</h3>
                <div className="kids-game-toggles">
                  {allKidsGames.map((game) => {
                    const shown = !(kidsSettings.hidden_ids || []).includes(game.id);
                    return (
                      <label key={game.id} className="kids-toggle">
                        <span>
                          <strong>{game.title}</strong>
                          <small>{game.kind === 'web_bundle' ? 'HTML5 Bundle' : 'Classic Flash'}</small>
                        </span>
                        <input
                          type="checkbox"
                          checked={shown}
                          onChange={() => toggleHidden(game.id)}
                        />
                      </label>
                    );
                  })}
                </div>
              </section>
            )}

            <section className="kids-modal-sec">
              <h3>iPad Home Screen Setup</h3>
              <ol className="kids-checklist">
                <li>Open <code>/arcade/kids</code> in Safari on iPad.</li>
                <li>Tap <strong>Share &rarr; Add to Home Screen</strong> for standalone mode.</li>
                <li>Optional: Turn on <strong>Settings &rarr; Accessibility &rarr; Guided Access</strong>.</li>
              </ol>
              <div className="kids-parent-links">
                <Link className="kids-pill" to="/arcade">Open Full Cozy Arcade</Link>
                {guest && <a className="kids-pill" href="/account?next=%2Farcade%2Fkids">Sign in for Profile Sync</a>}
              </div>
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
