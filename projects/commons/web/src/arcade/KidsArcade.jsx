import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {ArrowUp, Home, Lock, Volume2, VolumeX, X} from 'lucide-react';
import {registerPageAgent} from '@/components/ui/agent';
import {useSupabase} from '../contexts/SupabaseContext';
import {perArcadeAccount} from './perArcadeAccount.jsx';
import {SignInLink} from './ArcadeSignIn.jsx';
import {getUrl} from '../api';
import KidsMeadow, {glide} from './KidsMeadow.jsx';
import {GameArt, POKEMON} from './kidsArt.jsx';
import {playerAssetUrl, webBundleHash} from './playerOrigin.js';
import {KIDS_SOUNDS, playInSilentMode, quietKidsSound, setKidsMuted} from './kidsSounds.js';
import {NO_CONTENT_ORIGIN, openEntry} from '../fridge/fridgeContent.js';
import './kids-arcade.css';

const LOCAL_PREFS_KEY = 'arcade.kids.settings.v1';
const CATALOG_KEY = 'arcade.kids.catalog.v1';
const DEFAULT_KIDS_SETTINGS = {
  hidden_ids: [],
  hold_to_exit: true,
  muted: false,
  preset: 'all',
};
const OPENING_MS = 550;
const OPEN_LIMIT_MS = 20000;
const READY_LIMIT_MS = 8000;
const SLOW_MS = 1200;
const SLOWER_MS = 7000;
const SESSION_LIMIT_MS = 30000;

export function isKidsGame(game) {
  return String(game?.group || '').trim().toLowerCase() === 'kids';
}

function fitsPreset(game, preset) {
  if (preset === 'all' || game.id === POKEMON) return true;
  return (game.age_band === 'toddler') === (preset === 'toddler');
}

function isKidsFridgeLibrary(item) {
  if (!item) return false;
  const app = String(item.app || '').toLowerCase();
  const label = String(item.label || '').toLowerCase();
  return app === 'arcade-kids' || app === 'kids' || label.startsWith('kids-');
}

function isPokemonLibrary({app, label} = {}) {
  return app === 'arcade' && (label === POKEMON || String(label).startsWith(`${POKEMON}-`));
}

function KidsLoading({game, children}) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOWER_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="kids-cover">
      <div className="kids-cover-art"><GameArt id={game.id} thumb={playerAssetUrl(game.thumb_url)} /></div>
      <div role="status">
        <p>{`Opening ${game.title}…`}</p>
        {slow && <p className="kids-cover-slow">Still loading. Slow internet can make this take a minute.</p>}
      </div>
      <div className="kids-cover-bar" aria-hidden="true"><i /></div>
      {children}
    </div>
  );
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

function loadCachedBundle(owner) {
  try {
    const parsed = JSON.parse(localStorage.getItem(CATALOG_KEY));
    if (Array.isArray(parsed)) return parsed.length > 0 ? {games: parsed} : null;
    if (!parsed || !Array.isArray(parsed.games) || parsed.games.length === 0) return null;
    if (owner && parsed.owner && parsed.owner !== owner) return null;
    return {games: parsed.games};
  } catch {
    return null;
  }
}

function saveCachedBundle(games, owner) {
  try {
    if (games.length > 0) localStorage.setItem(CATALOG_KEY, JSON.stringify(owner ? {owner, games} : games));
    else localStorage.removeItem(CATALOG_KEY);
  } catch {
    // Ignore restricted storage frames.
  }
}

function HoldButton({durationMs, requireHold = true, onComplete, className, ariaLabel, buttonRef, children}) {
  const [progress, setProgress] = useState(0);
  const rafRef = useRef(null);
  const startRef = useRef(0);

  const stop = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    setProgress(0);
  }, []);

  useEffect(() => {
    document.addEventListener('visibilitychange', stop);
    return () => {
      document.removeEventListener('visibilitychange', stop);
      stop();
    };
  }, [stop]);

  const beginHold = useCallback(() => {
    if (!requireHold) {
      onComplete();
      return;
    }
    if (rafRef.current) return;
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

  const start = useCallback((event) => {
    event.preventDefault();
    beginHold();
  }, [beginHold]);

  const circumference = 113.1;
  return (
    <button
      ref={buttonRef}
      type="button"
      className={className}
      aria-label={ariaLabel}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onBlur={stop}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (!e.repeat) beginHold();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === 'Enter' || e.key === ' ') stop();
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

// Covers the stage until the game's page is there. A page that loads but never says it is ready may still be
// playing, so that only offers a retry below it.
function useStage(launch, frameRef, frameOrigin) {
  const [stage, setStage] = useState('opening');
  useLayoutEffect(() => {
    setStage('opening');
    if (!launch) return undefined;
    const receive = (event) => {
      if (event.origin !== frameOrigin || event.source !== frameRef.current?.contentWindow) return;
      if (['cozy-game-ready', 'arcade-ready'].includes(event.data?.type)) setStage('ready');
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [launch, frameRef, frameOrigin]);
  useEffect(() => {
    if (!launch || !['opening', 'loaded'].includes(stage)) return undefined;
    const timer = setTimeout(() => setStage(stage === 'opening' ? 'stuck' : 'unsure'), stage === 'opening' ? OPEN_LIMIT_MS : READY_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [launch, stage]);
  const loaded = useCallback(() => setStage((now) => (now === 'ready' ? now : 'loaded')), []);
  return [stage, loaded];
}

function KidsArcade({session}) {
  const {supabase} = useSupabase();
  const [bundle, setBundle] = useState(() => (session === null ? null : loadCachedBundle(session?.user?.id)));
  const [fridgeItems, setFridgeItems] = useState([]);
  const [hasPokemon, setHasPokemon] = useState(() => Boolean(bundle?.games.some(({id}) => id === POKEMON)));
  const [kidsSettings, setKidsSettings] = useState(loadLocalPrefs);
  const [launch, setLaunch] = useState(null);
  const [openingId, setOpeningId] = useState(null);
  const [parentOpen, setParentOpen] = useState(false);
  const [away, setAway] = useState(false);
  const scrollerRef = useRef(null);
  const spotRef = useRef(0);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [notice, setNotice] = useState('');
  const frameRef = useRef(null);
  const openingRef = useRef(false);
  const editedRef = useRef(false);
  const parentButtonRef = useRef(null);
  const parentCloseRef = useRef(null);

  useEffect(() => registerPageAgent(), []);

  const closeParentModal = useCallback(() => {
    setParentOpen(false);
    requestAnimationFrame(() => parentButtonRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!parentOpen) return undefined;
    parentCloseRef.current?.focus();
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeParentModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [parentOpen, closeParentModal]);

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
    const prevTitle = document.title;
    document.title = 'Cozy Arcade Kids';
    document.head.append(manifest);

    // iOS reads the first matching tag in <head> and ignores duplicates.
    const restore = [
      ['link', 'rel', 'apple-touch-icon', 'href', '/arcade-kids-icon-180.png'],
      ['meta', 'name', 'apple-mobile-web-app-capable', 'content', 'yes'],
      ['meta', 'name', 'apple-mobile-web-app-title', 'content', 'Cozy Kids'],
    ].map(([tag, key, name, attribute, value]) => {
      const existing = document.head.querySelector(`${tag}[${key}="${name}"]`);
      const element = existing || document.createElement(tag);
      const previous = element.getAttribute(attribute);
      element.setAttribute(key, name);
      element.setAttribute(attribute, value);
      if (!existing) document.head.append(element);
      return () => {
        if (!existing) element.remove();
        else if (previous === null) element.removeAttribute(attribute);
        else element.setAttribute(attribute, previous);
      };
    });
    return () => {
      document.title = prevTitle;
      manifest.remove();
      restore.forEach((undo) => undo());
    };
  }, []);

  const [stage, stageLoaded] = useStage(launch, frameRef, frameOrigin);
  const [slowId, setSlowId] = useState(null);
  useEffect(() => {
    if (!openingId) return undefined;
    const timer = setTimeout(() => setSlowId(openingId), SLOW_MS);
    return () => {
      clearTimeout(timer);
      setSlowId(null);
    };
  }, [openingId]);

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
            setHasPokemon(false);
            saveCachedBundle([]);
          }
          return;
        }
        const fridge = request('/fridge/library').then((library) => {
          const items = library?.items || [];
          const pokemon = items.some(isPokemonLibrary);
          if (!cancelled) {
            setFridgeItems(items.filter(isKidsFridgeLibrary));
            setHasPokemon(pokemon);
          }
          return pokemon;
        }).catch(() => null);
        const [pkg, prof] = await Promise.all([
          request('package'),
          request('profile').catch(() => null),
        ]);
        if (cancelled) return;
        setBundle(pkg);
        const games = pkg.games || [];
        const owner = session?.user?.id;
        saveCachedBundle(games.filter(isKidsGame), owner);
        void fridge.then((pokemon) => {
          if (!cancelled && pokemon) saveCachedBundle(games.filter((game) => isKidsGame(game) || game.id === POKEMON), owner);
        });
        if (!editedRef.current && prof?.kids && typeof prof.kids === 'object') {
          const merged = {...DEFAULT_KIDS_SETTINGS, ...prof.kids};
          setKidsSettings(merged);
          saveLocalPrefs(merged);
        }
      } catch (err) {
        if (!cancelled) setNotice(err?.message || 'Could not load Cozy Kids shelf.');
      }
    })();
    return () => { cancelled = true; };
  }, [session, guest, request]);

  // Listen in the same commit as the iframe: a cached player can say it is ready before the next paint.
  useLayoutEffect(() => {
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
    return [...games.filter(({id}) => hasPokemon && id === POKEMON), ...games.filter(isKidsGame)];
  }, [bundle, hasPokemon]);

  const visibleGames = useMemo(() => {
    const hidden = new Set(kidsSettings.hidden_ids || []);
    return allKidsGames.filter((game) => !hidden.has(game.id) && fitsPreset(game, kidsSettings.preset));
  }, [allKidsGames, kidsSettings.hidden_ids, kidsSettings.preset]);

  const presetGames = useMemo(
    () => allKidsGames.filter((game) => fitsPreset(game, kidsSettings.preset)),
    [allKidsGames, kidsSettings.preset],
  );

  const persistKidsSettings = useCallback(async (next) => {
    editedRef.current = true;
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
    if (openingRef.current) return;
    openingRef.current = true;
    setOpeningId(game.id);
    setNotice('');
    try {
      const endpoint = guest ? 'guest/sessions' : 'sessions';
      const [next] = await Promise.all([
        Promise.race([
          request(endpoint, 'POST', {game: game.id}),
          new Promise((_, reject) => { setTimeout(() => reject(new Error(`${game.title} is taking too long. Tap it to try again.`)), SESSION_LIMIT_MS); }),
        ]),
        new Promise((resolve) => { setTimeout(resolve, OPENING_MS); }),
      ]);
      quietKidsSound();
      if (next?.kind === 'web_bundle' && typeof next.launch_url === 'string') {
        const hash = next.profile_token ? `#profile=${encodeURIComponent(next.profile_token)}` : '';
        setLaunch({
          ...next,
          source: game,
          title: game.title,
          embed_url: game.id === POKEMON ? `${next.launch_url}?kids=1#${webBundleHash(next)}` : `${next.launch_url}${hash}`,
        });
      } else {
        setLaunch({...next, source: game, title: game.title});
      }
    } catch (err) {
      setNotice(err?.message || 'Could not start this game right now.');
    } finally {
      openingRef.current = false;
      setOpeningId(null);
    }
  }, [guest, request]);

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

  useEffect(() => {
    playInSilentMode(!kidsSettings.muted);
    return () => playInSilentMode(false);
  }, [kidsSettings.muted]);

  const toggleSound = () => {
    const muted = !kidsSettings.muted;
    setKidsMuted(muted);
    if (!muted) KIDS_SOUNDS.day();
    void persistKidsSettings({...kidsSettings, muted});
  };

  const sendMute = useCallback(() => {
    if (launch?.kind !== 'web_bundle') return;
    frameRef.current?.contentWindow?.postMessage({type: 'cozy-mute', muted: kidsSettings.muted}, frameOrigin);
  }, [launch, frameOrigin, kidsSettings.muted]);

  const toggleHidden = useCallback((gameId) => {
    const current = new Set(kidsSettings.hidden_ids || []);
    if (current.has(gameId)) current.delete(gameId);
    else current.add(gameId);
    void persistKidsSettings({...kidsSettings, hidden_ids: Array.from(current)});
  }, [kidsSettings, persistKidsSettings]);

  let message = notice;
  if (!message && !bundle) message = 'Loading the games…';
  if (!message && bundle && visibleGames.length === 0) {
    if (guest) message = 'Grown-ups: hold Parents to open the games.';
    else if (allKidsGames.length > 0) message = 'Grown-ups: every game is hidden. Hold Parents to change the age or turn games back on.';
    else message = 'Grown-ups: no Kids games are published yet.';
  }

  const waiting = !launch && slowId && allKidsGames.find(({id}) => id === slowId);
  const retry = launch && (
    <button type="button" className="kids-pill" disabled={Boolean(openingId)} onClick={() => { exitGame(); void playGame(launch.source); }}>Try again</button>
  );

  return (
    <div className="kids-shell">
      {/* ACTIVE GAME STAGE */}
      {launch && (
        <div className="kids-stage" role="region" aria-label={launch.title || 'Game'}>
          <iframe
            key={launch.embed_url || launch.id}
            ref={frameRef}
            className="kids-frame"
            title={`${launch.title || launch.game} game`}
            src={frameSource}
            onLoad={() => { stageLoaded(); sendMute(); }}
            allow="autoplay; fullscreen; gamepad"
          />
          {(stage === 'opening' || stage === 'stuck') && (
            <KidsLoading game={launch.source}>
              {stage === 'stuck' && retry}
            </KidsLoading>
          )}
          {stage === 'unsure' && <div className="kids-retry" role="status"><span>Can’t see the game?</span>{retry}</div>}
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
        <main className="kids-launcher">
          <KidsMeadow
            games={visibleGames}
            fridgeItems={fridgeItems}
            ready={bundle !== null}
            guest={guest}
            muted={kidsSettings.muted}
            openingId={openingId}
            scroller={scrollerRef}
            spot={spotRef}
            onAway={setAway}
            onPlay={playGame}
            onOpenFridge={openFridgeItem}
          />
          <header className="kids-topbar">
            <div className="kids-brand">
              {away
                ? <button type="button" className="kids-back" aria-label="Back to the top" onClick={() => glide(scrollerRef.current, 0)}><ArrowUp size={30} strokeWidth={3.5} aria-hidden="true" /></button>
                : <img src="/arcade-kids-icon.svg" alt="" width="38" height="38" className="kids-brand-icon" />}
              <h1 className={`kids-title${away ? ' is-away' : ''}`}>Cozy Kids</h1>
            </div>

            <div className="kids-actions">
              <button
                type="button"
                className={`kids-pill${kidsSettings.muted ? ' is-muted' : ''}`}
                aria-label={kidsSettings.muted ? 'Unmute calm sound' : 'Mute sound'}
                onClick={toggleSound}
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
                buttonRef={parentButtonRef}
              >
                <Lock size={15} className="kids-parent-glyph" aria-hidden="true" />
                <span className="kids-parent-label">Parents</span>
              </HoldButton>
            </div>
          </header>

          {message && <p className="kids-notice" role="status">{message}</p>}
        </main>
      )}

      {waiting && <div className="kids-stage"><KidsLoading game={waiting} /></div>}

      {/* PARENT CORNER MODAL (ONLY REACHABLE VIA HOLD) */}
      {parentOpen && (
        <div
          className="kids-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="kids-parent-title"
          onClick={(e) => { if (e.target === e.currentTarget) closeParentModal(); }}
        >
          <div className="kids-modal">
            <div className="kids-modal-head">
              <h2 id="kids-parent-title">Parent Corner</h2>
              <button ref={parentCloseRef} type="button" className="kids-pill" onClick={closeParentModal} aria-label="Close Parent Corner">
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
                  ['toddler', 'Toddlers (1½–3)'],
                  ['older', 'Older Kids (4+)'],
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

            {presetGames.length > 0 && (
              <section className="kids-modal-sec">
                <h3>Visible Games on This Profile</h3>
                <div className="kids-game-toggles">
                  {presetGames.map((game) => {
                    const shown = !(kidsSettings.hidden_ids || []).includes(game.id);
                    return (
                      <label key={game.id} className="kids-toggle">
                        <span>
                          <strong>{game.title}</strong>
                          {game.description && <small>{game.description}</small>}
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
                {guest ? <SignInLink className="kids-pill" /> : <a className="kids-pill" href="/account">Your account</a>}
              </div>
            </section>
          </div>
        </div>
      )}
    </div>
  );
}

export default perArcadeAccount(KidsArcade);
