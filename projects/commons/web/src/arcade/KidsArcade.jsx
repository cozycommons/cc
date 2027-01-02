import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {ArcadeLink as Link, PackagePreview, usePreviewDigest} from './PackagePreview.jsx';
import {ArrowUp, Home, Lock, Volume2, VolumeX, X} from 'lucide-react';
import {registerPageAgent} from '@/components/ui/agent';
import {useSupabase} from '../contexts/SupabaseContext';
import {perArcadeAccount} from './perArcadeAccount.jsx';
import {SignInLink} from './ArcadeSignIn.jsx';
import {getUrl} from '../api';
import KidsMeadow, {glide} from './KidsMeadow.jsx';
import GameLoading, {useGameLoading} from './GameLoading.jsx';
import {coverState, describeLaunch, startChecks} from './launchChecks.js';
import {startPlaying, takeKilledGame} from './playing.js';
import {reopenPage, takeResume} from './reopenPage.js';
import {GameArt, POKEMON} from './kidsArt.jsx';
import {playerAssetUrl, playerBase, webBundleHash} from './playerOrigin.js';
import {useGameEntry} from './kidsHistory.js';
import {keepStars} from './kidsStars.js';
import {onShelf} from './kidsTrain.js';
import {KIDS_SOUNDS, playInSilentMode, quietKidsSound, setKidsMuted} from './kidsSounds.js';
import {NO_CONTENT_ORIGIN, openEntry} from '../fridge/fridgeContent.js';
import {decodePhotoCode} from '@cozy/perf/photoCode.mjs';
import {isAutomated} from '../perf/automated.js';
import {sender} from '../perf/perfClient.js';
import {IncidentQR} from '../perf/IncidentStamp.jsx';
import {createTrail, faultOf, forensicsOf, scrub} from '../perf/forensics.js';
import {deviceLine, errorClassOf, isIncident, stampFor, traceIds} from '../perf/incident.js';
import {makeLaunchId, navigationType, packageDigest, postLoadReport} from '../perf/loadFacts.js';
import {reporter} from '../perf/perfReports.js';
import {useCozyLoad} from '../perf/useCozyLoad.js';
import './kids-arcade.css';

const LOCAL_PREFS_KEY = 'arcade.kids.settings.v1';
const CATALOG_KEY = 'arcade.kids.catalog.v1';
const PENDING_LOAD_KEY = 'arcade.kids.pendingLoad.v1';
const RELOAD_WINDOW_KEY = 'arcade.kids.reloads.v1';
const RELOAD_WINDOW_MS = 120_000;
const PENDING_STALE_MS = 5 * 60_000;
const DEFAULT_KIDS_SETTINGS = {
  hidden_ids: [],
  hold_to_exit: true,
  muted: false,
  preset: 'all',
};
const HOLD_MS = 1200;
const HOLD_HINT_MS = 1100;
const EXIT_CLICK_GUARD_MS = 350;
const EXIT_POINTER_FALLBACK_MS = 2500;
const SHELF_SOUND_TAIL_MS = 900;
const WARM_AFTER_MS = 300;
const PROGRESS_UNITS = 10000;
const SLOW_MS = 1200;
// Early enough to have both answers when the screen gives up at 20 seconds.
const CHECK_AFTER_MS = 10_000;
// A game's page speaks before it has loaded, so one that loaded in silence is asked for again soon.
const CHECK_SILENT_AFTER_MS = 2000;
// A page that does not go away in this time is not going to.
const REOPEN_LIMIT_MS = 8000;
const FAILURES = ['stuck', 'unsure', 'session_error', 'session_timeout', 'shelf_error'];
const SESSION_LIMIT_MS = 30000;
// [say it is slow, offer another go]. The launch request has its own limit, so connect only reaches the first.
const LAUNCH_LIMITS = {connect: [4000, SESSION_LIMIT_MS + 1000], download: [7000, 20000], warm: [4000, 8000]};
const SHELF_LIMITS = {auth: [7000, 20000], manifest: [7000, 20000]};
const ATTEMPT_LIMIT_MS = 12000;
const SESSION_CHECK_LIMIT_MS = 6000;
const RETRY_DELAY_MS = 400;
const TICKET_BUFFER_MS = 60 * 60 * 1000;
const MAX_PLAY_INCIDENTS = 4;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

function isOffline() {
  try {
    return navigator.onLine === false;
  } catch {
    return false;
  }
}

function freshJwtToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4)));
    if (typeof payload?.exp === 'number' && payload.exp * 1000 - Date.now() > 60_000) return token;
  } catch {
    return null;
  }
  return null;
}

function classifyCache(requestCount, cachedCount) {
  if (cachedCount > 0 && requestCount === 0) return 'hit';
  if (cachedCount > 0 && requestCount > 0) return 'partial';
  if (requestCount > 0) return 'miss';
  return 'unknown';
}

const newShelfRecord = ({trace, stageTimes}, retries) => ({
  launchId: makeLaunchId(), stageTimes, game: '_shelf', entrySource: 'shelf', group: 'kids', requestId: null, trace, photoCode: null, tapAt: 0,
  retries, completed: false, sentFinal: false, trail: createTrail(0),
});

// An automated browser reports no loads, so it leaves these records alone: one of its own would be told as a person's
// interrupted load on the next visit, and taking a person's would lose it.
function readPendingLoad() {
  if (isAutomated()) return null;
  try {
    const raw = localStorage.getItem(PENDING_LOAD_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.launchId || !parsed?.game || typeof parsed.startedAt !== 'number') return null;
    if (Date.now() - parsed.startedAt > PENDING_STALE_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writePendingLoad(entry) {
  if (isAutomated()) return;
  try {
    if (entry) localStorage.setItem(PENDING_LOAD_KEY, JSON.stringify(entry));
    else localStorage.removeItem(PENDING_LOAD_KEY);
  } catch {
    // Ignore restricted storage frames.
  }
}

function recordVisitAndCountReloads(navType, hadInterruptedLoad) {
  if (isAutomated()) return 0;
  const now = Date.now();
  try {
    const raw = localStorage.getItem(RELOAD_WINDOW_KEY);
    const prev = Array.isArray(JSON.parse(raw || '[]')) ? JSON.parse(raw || '[]') : [];
    const recent = prev.filter((ts) => typeof ts === 'number' && now - ts >= 0 && now - ts <= RELOAD_WINDOW_MS);
    const isReload = navType === 'reload' || hadInterruptedLoad || recent.length > 0;
    const next = [...recent, now].slice(-20);
    localStorage.setItem(RELOAD_WINDOW_KEY, JSON.stringify(next));
    // First visit in the window has 0 reloads; each subsequent reload/reopen increments the count.
    return isReload ? Math.max(navType === 'reload' || hadInterruptedLoad ? 1 : 0, next.length - 1) : 0;
  } catch {
    return navType === 'reload' || hadInterruptedLoad ? 1 : 0;
  }
}

export function isKidsGame(game) {
  return String(game?.group || '').trim().toLowerCase() === 'kids';
}

function fitsPreset(game, preset) {
  if (!onShelf(game, preset)) return false;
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

// A thumb covers the button it holds, so the ring fills in the middle of the screen.
function HoldButton({requireHold = true, nudge = 0, onComplete, className, ariaLabel, buttonRef, icon: Icon, says, children}) {
  const [hold, setHold] = useState('');
  const rafRef = useRef(null);
  const activePointerRef = useRef(null);
  const suppressClickRef = useRef(false);
  const nudged = useRef(nudge);

  const stop = useCallback(() => {
    activePointerRef.current = null;
    if (!rafRef.current) return;
    cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    setHold('short');
  }, []);

  useEffect(() => {
    if (nudged.current === nudge) return;
    nudged.current = nudge;
    setHold('nudge');
  }, [nudge]);

  useEffect(() => {
    if (!hold || hold === 'on') return undefined;
    const timer = setTimeout(() => setHold(''), HOLD_HINT_MS);
    return () => clearTimeout(timer);
  }, [hold]);

  useEffect(() => {
    document.addEventListener('visibilitychange', stop);
    return () => {
      document.removeEventListener('visibilitychange', stop);
      activePointerRef.current = null;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [stop]);

  const beginHold = useCallback((pointerId = null) => {
    if (!requireHold) {
      onComplete(pointerId);
      return;
    }
    if (rafRef.current) return;
    const began = performance.now();
    setHold('on');
    const tick = (now) => {
      if (now - began < HOLD_MS) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }
      const completedPointer = activePointerRef.current;
      rafRef.current = null;
      activePointerRef.current = null;
      suppressClickRef.current = true;
      setHold('');
      onComplete(completedPointer);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [requireHold, onComplete]);

  const start = useCallback((event) => {
    const isSecondary = event.isPrimary === false && (Boolean(event.pointerType) || event.pointerId !== 0);
    if (isSecondary || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    const pointerId = typeof event.pointerId === 'number' ? event.pointerId : null;
    if (!requireHold) {
      suppressClickRef.current = true;
      beginHold(pointerId);
      return;
    }
    if (rafRef.current) return;
    suppressClickRef.current = false;
    activePointerRef.current = pointerId;
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore synthetic pointer events without an active browser pointer.
    }
    beginHold(pointerId);
  }, [requireHold, beginHold]);

  const handlePointerMove = useCallback((event) => {
    if (!rafRef.current) return;
    if (activePointerRef.current !== null && event.pointerId !== activePointerRef.current) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!(rect.width > 0 || rect.height > 0)) return;
    if (
      event.clientX < rect.left - 18
      || event.clientX > rect.right + 18
      || event.clientY < rect.top - 18
      || event.clientY > rect.bottom + 18
    ) {
      stop();
    }
  }, [stop]);

  const handlePointerEnd = useCallback((event) => {
    if (activePointerRef.current === null || event.pointerId === activePointerRef.current) stop();
  }, [stop]);

  const handleClick = useCallback((event) => {
    const suppressed = suppressClickRef.current;
    suppressClickRef.current = false;
    if (suppressed) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (!requireHold) onComplete(null);
  }, [requireHold, onComplete]);

  return (
    <button
      ref={buttonRef}
      type="button"
      className={className}
      aria-label={ariaLabel}
      onPointerDown={start}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onClick={handleClick}
      onBlur={stop}
      onContextMenu={(e) => e.preventDefault()}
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
      {children}
      {hold && createPortal(
        <div className={`kids-holding is-${hold === 'on' ? 'on' : 'short'}`} style={{'--hold-ms': `${HOLD_MS}ms`}} aria-hidden="true">
          <div className="kids-holding-dial">
            <svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="52" /><circle className="kids-holding-fill" cx="60" cy="60" r="52" pathLength="1" /></svg>
            <Icon size={64} strokeWidth={2.4} />
          </div>
          <p>{{on: 'Keep holding', short: 'Hold a bit longer', nudge: 'Hold the house'}[hold]} {says}</p>
        </div>,
        document.body,
      )}
    </button>
  );
}

function KidsArcade({session}) {
  const {supabase} = useSupabase();
  const preview = usePreviewDigest();
  const [bundle, setBundle] = useState(() => (preview || session === null ? null : loadCachedBundle(session?.user?.id)));
  const hadCachedBundleRef = useRef(Boolean(bundle));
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
  // {text, incident, retry}: a failure keeps its photo code and its own way to try again.
  const [notice, setNotice] = useState(null);
  const {load, begin: beginLaunch, end: endLaunch, fail: failLaunch} = useCozyLoad(LAUNCH_LIMITS);
  const {load: shelfLoad, begin: beginShelf, fail: failShelf} = useCozyLoad(SHELF_LIMITS);
  const [shelfRetry, setShelfRetry] = useState(0);
  const frameRef = useRef(null);
  // The launch being asked for, so that Home, Back and Try again can call it off.
  const openingRef = useRef(null);
  const editedRef = useRef(false);
  const launchCacheRef = useRef(new Map());
  const warmingRef = useRef(new Map());
  // Tickets asked for before the tap. The first launch that uses one also takes over its trace.
  const warmedRef = useRef(new Map());
  const retryGameRef = useRef(null);
  const telemetryRef = useRef(null);
  const shelfTelemetryRef = useRef(null);
  // {code, at, details} of the failure that the stage shows.
  const [failure, setFailure] = useState(null);
  const visitMetaRef = useRef(null);
  if (visitMetaRef.current === null) {
    const navType = navigationType();
    const interrupted = readPendingLoad();
    if (interrupted) writePendingLoad(null);
    const reloads = recordVisitAndCountReloads(navType, Boolean(interrupted));
    visitMetaRef.current = {navType, reloads, interrupted, reportedInterrupted: false, shelfReported: false};
  }
  const attemptRef = useRef(0);
  const exitedAtRef = useRef(-Infinity);
  const exitPointerRef = useRef(null);
  const clearExitPointerRef = useRef(null);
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
  const assetOrigin = useMemo(() => {
    try {
      return new URL(playerBase({apiUrl: api}), location.href).origin;
    } catch {
      return '';
    }
  }, [api]);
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
    const preconnects = [];
    for (const origin of new Set([api, assetOrigin])) {
      if (!origin || origin === location.origin) continue;
      const link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = origin;
      document.head.append(link);
      preconnects.push(link);
    }

    return () => {
      document.title = prevTitle;
      manifest.remove();
      preconnects.forEach((link) => link.remove());
      restore.forEach((undo) => undo());
    };
  }, [api, assetOrigin]);

  const sendLoadTelemetry = useCallback((record, outcome, extra = {}) => {
    if (!record) return;
    // A failure is told whatever came before it, and without waiting for sign-in: someone is looking at it.
    if (!FAILURES.includes(outcome) && (record.sentFinal || (!guest && !session?.access_token))) return;
    if (outcome === 'painted' || outcome === 'aborted' || outcome === 'reloaded') record.sentFinal = true;
    const visit = visitMetaRef.current;
    postLoadReport({
      api,
      token: session?.access_token,
      stages: record.stageTimes?.(),
      forensics: FAILURES.includes(outcome) ? forensicsOf(record) : undefined,
      report: {
        launch_id: record.launchId,
        game: record.game,
        surface: 'kids',
        entry_source: record.entrySource || 'unknown',
        group: record.group || 'unknown',
        outcome,
        retries: Math.min(20, record.retries || 0),
        page_age_s: Math.min(2_592_000, Math.floor(performance.now() / 1000)),
        reloads: record.reloads ?? visit?.reloads ?? 0,
        nav_type: record.navType ?? visit?.navType ?? 'unknown',
        session_ms: record.sessionMs,
        html_ms: record.htmlMs,
        ready_ms: record.readyMs,
        first_frame_ms: record.firstFrameMs,
        abandoned_ms: record.abandonedMs,
        package: record.packageDigest,
        request_id: record.requestId,
        trace: record.trace,
        photo_code: record.photoCode,
        ...extra,
      },
    });
  }, [api, guest, session?.access_token]);

  // If the previous visit was refreshed or closed mid-load, report it once signed-in auth is ready.
  useEffect(() => {
    if (!guest && !session?.access_token) return;
    const visit = visitMetaRef.current;
    if (!visit?.interrupted || visit.reportedInterrupted) return;
    visit.reportedInterrupted = true;
    const prev = visit.interrupted;
    const abandonedMs = Math.max(0, Math.min(300_000, Date.now() - prev.startedAt));
    sendLoadTelemetry(
      {
        launchId: prev.launchId,
        game: prev.game,
        entrySource: prev.entrySource || 'unknown',
        group: prev.group || 'kids',
        packageDigest: prev.packageDigest || null,
        trace: prev.trace,
        photoCode: prev.photoCode,
        retries: prev.retries || 0,
        reloads: Math.max(1, visit.reloads),
        navType: visit.navType,
        abandonedMs,
        sentFinal: false,
      },
      'reloaded',
    );
  }, [guest, sendLoadTelemetry, session?.access_token]);

  // What an earlier visit could not say: failures it had no network for, and a game that the device closed.
  const lookedBackRef = useRef(false);
  useEffect(() => {
    if (lookedBackRef.current || (!guest && !session?.access_token)) return;
    lookedBackRef.current = true;
    const auth = {api, token: session?.access_token};
    reporter.flush(auth);
    void takeKilledGame().then((killed) => { if (killed) reporter.loadReport({...auth, ...killed}); });
  }, [api, guest, session?.access_token]);

  // The launcher sees these even when the game's page never came.
  useEffect(() => {
    const seen = (kind) => () => telemetryRef.current?.trail.add(kind);
    const [online, offline] = [seen('online'), seen('offline')];
    const shown = () => telemetryRef.current?.trail.add(document.hidden ? 'hidden' : 'visible');
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', shown);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', shown);
    };
  }, []);

  // Catch users refreshing or closing the tab/PWA while a game or the shelf is still loading.
  useEffect(() => {
    const onPageHide = () => {
      const active = telemetryRef.current;
      if (active && !active.completed && !active.sentFinal) {
        const elapsed = Math.max(0, performance.now() - active.tapAt);
        active.abandonedMs = elapsed;
        sendLoadTelemetry(active, 'aborted');
        return;
      }
      const shelf = shelfTelemetryRef.current;
      if (shelf && !shelf.completed && !shelf.sentFinal) {
        shelf.abandonedMs = Math.max(0, performance.now() - shelf.tapAt);
        sendLoadTelemetry(shelf, 'aborted');
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [sendLoadTelemetry]);

  const whatHappened = useCallback((rec, waitedMs, error) => {
    const cover = coverState();
    const details = describeLaunch({signedIn: session === undefined ? undefined : !guest, ...rec, waitedMs, cover, error});
    const {api: server, game} = rec.checks || {};
    const probe = server && game
      ? (server.ok ? (game.ok ? 'both' : 'api_only') : (game.ok ? 'game_only' : 'neither'))
      : undefined;
    return {details, facts: {
      error: details.join(' · ').slice(0, 160), cover, probe,
      api_probe_ms: server?.ms, game_probe_ms: game?.ms, game_status: game?.status,
    }};
  }, [guest, session]);

  const handleStageTelemetry = useCallback((event, data, evidence) => {
    const rec = telemetryRef.current;
    if (!rec) return;
    const elapsed = Math.max(0, performance.now() - rec.tapAt);
    if (event === 'loaded') {
      rec.trail.add('frame', 'loaded');
      if (rec.htmlMs === null) rec.htmlMs = elapsed;
      return;
    }
    if (event === 'ready') {
      rec.trail.add('ready');
      rec.completed = true;
      writePendingLoad(null);
      if (rec.readyMs === null) rec.readyMs = elapsed;
      sendLoadTelemetry(rec, 'ready');
      return;
    }
    if (event === 'painted') {
      rec.trail.add('painted');
      rec.completed = true;
      writePendingLoad(null);
      if (rec.readyMs === null) rec.readyMs = elapsed;
      if (rec.firstFrameMs === null) rec.firstFrameMs = elapsed;
      const transferBytes = Number.isFinite(data?.transferBytes) ? Math.max(0, Math.round(data.transferBytes)) : undefined;
      const requestCount = Number.isFinite(data?.requestCount) ? Math.max(0, Math.round(data.requestCount)) : undefined;
      const cachedCount = Number.isFinite(data?.cachedCount) ? Math.max(0, Math.round(data.cachedCount)) : undefined;
      sendLoadTelemetry(rec, 'painted', {
        cache: requestCount !== undefined && cachedCount !== undefined ? classifyCache(requestCount, cachedCount) : 'unknown',
        ...(transferBytes !== undefined ? {transfer_bytes: transferBytes} : {}),
        ...(requestCount !== undefined ? {request_count: requestCount} : {}),
        ...(cachedCount !== undefined ? {cached_count: cachedCount} : {}),
      });
      return;
    }
    if (event === 'stuck' || event === 'unsure') {
      if (rec.failedAs === event) return;
      rec.failedAs = event;
      rec.photoCode = data.code;
      rec.evidence = evidence;
      const {stage, errorClass} = decodePhotoCode(data.code);
      rec.trail.add(event, `${stage} ${errorClass}`);
      const {details, facts} = whatHappened(rec, elapsed, data.errorClass);
      setFailure({code: data.code, at: data.at, details});
      const pending = readPendingLoad();
      if (pending?.launchId === rec.launchId) writePendingLoad({...pending, photoCode: data.code});
      sendLoadTelemetry(rec, event, facts);
    }
  }, [sendLoadTelemetry, whatHappened]);

  // A try that ends behind the loading screen, because the next one begins by itself. Nobody saw it fail, so it gets no
  // photo code, which is what pages the team. If the next one fails too, that one is on the screen and does.
  const tellHiddenRetry = useCallback((rec, errorClass = 'stalled') => {
    sendLoadTelemetry(rec, 'reloaded', whatHappened(rec, Math.max(0, performance.now() - rec.tapAt), errorClass).facts);
    writePendingLoad(null);
  }, [sendLoadTelemetry, whatHappened]);

  const [loading, frameLoaded, frameRefused] = useGameLoading(launch, frameRef, frameOrigin, {speaks: true});
  const [reopening, setReopening] = useState(false);
  const trackerRef = useRef(null);
  useEffect(() => {
    if (!launch || !['opening', 'loaded'].includes(loading.stage)) return undefined;
    let over = false;
    const timer = setTimeout(() => {
      const record = telemetryRef.current;
      if (!record) return;
      // The page may only ask the API's own origin.
      const page = frameOrigin === new URL(api, location.href).origin ? frameSource.split('#')[0].replace('?cz_frame=', '?cz_probe=') : null;
      record.checks = startChecks(api, page, (status) => {
        if (!over && loading.stage === 'loaded') frameRefused(errorClassOf(status ? {status} : {message: 'network'}));
      }, (name, {status, ms}) => record.trail.add('probe', `${name} ${status ? `${status} in ${ms} ms` : 'no answer'}`));
    }, loading.stage === 'loaded' ? CHECK_SILENT_AFTER_MS : CHECK_AFTER_MS);
    return () => { over = true; clearTimeout(timer); };
  }, [launch, loading.stage, api, frameOrigin, frameSource, frameRefused]);
  // Listen in the same commit as the iframe: a cached game can say it is ready before the next paint.
  useLayoutEffect(() => {
    if (!launch) return undefined;
    const receive = (event) => {
      if (event.origin !== frameOrigin || event.source !== frameRef.current?.contentWindow) return;
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      const {type, at, points} = data;
      if (type === 'cozy-kids-world') keepStars(points);
      if (type === 'cozy-game-progress' && Number.isFinite(at)) {
        trackerRef.current?.progress({bytes: Math.round(at * PROGRESS_UNITS), bytesTotal: PROGRESS_UNITS});
        const quarter = Math.floor(Math.min(1, at) * 4);
        const record = telemetryRef.current;
        if (record && quarter > record.quarter) {
          record.quarter = quarter;
          record.trail.add('progress', `${quarter * 25}%`);
        }
      }
      if (type === 'cozy-game-incident') {
        const record = telemetryRef.current;
        if (!record) return;
        record.incidentsSent ??= new Set();
        if (record.incidentsSent.size >= MAX_PLAY_INCIDENTS) return;
        const errorClass = (typeof data.error_class === 'string' && data.error_class)
          || (typeof data.errorClass === 'string' && data.errorClass)
          || 'game_error';
        const detail = typeof data.error_detail === 'string'
          ? data.error_detail
          : (typeof data.errorDetail === 'string'
            ? data.errorDetail
            : (typeof data.detail === 'string' ? data.detail : ''));
        const failedAsset = typeof data.failed_asset === 'string'
          ? data.failed_asset
          : (typeof data.failedAsset === 'string' ? data.failedAsset : '');
        const cleanDetail = detail ? scrub(detail.replace(/\r?\n/g, ' '), 240) : '';
        const cleanAsset = failedAsset ? scrub(failedAsset.replace(/\r?\n/g, ' '), 160) : '';
        const key = `${errorClass}:${cleanAsset}:${cleanDetail.slice(0, 60)}`;
        if (record.incidentsSent.has(key)) return;
        record.incidentsSent.add(key);
        const stack = typeof data.stack === 'string' ? data.stack : undefined;
        const playMs = Number.isFinite(data.play_ms)
          ? data.play_ms
          : (Number.isFinite(data.playMs) ? data.playMs : Math.max(0, performance.now() - (record.tapAt + (record.readyMs ?? 0))));
        record.trail.add('play', `${errorClass} ${cleanAsset || cleanDetail.slice(0, 60)}`.trim());
        reporter.playIncident({
          api,
          token: session?.access_token,
          report: {
            trace: record.trace,
            game: record.game,
            surface: 'kids',
            play_ms: playMs,
            error_class: errorClass,
            error_detail: detail || undefined,
            stack,
            failed_asset: failedAsset || undefined,
          },
          forensics: forensicsOf(record),
        });
        return;
      }
      const outcome = {'cozy-game-ready': 'ready', 'arcade-ready': 'ready', 'cozy-game-painted': 'painted'}[type];
      if (!outcome) return;
      trackerRef.current?.ready();
      handleStageTelemetry(outcome, data);
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [api, launch, frameOrigin, handleStageTelemetry, session?.access_token]);
  // An automatic retry has already begun its own record when these run, and must not inherit this launch's failure.
  // A page that spoke but never said it is ready may still be playing, so that only offers a retry below it.
  // Before that, the screen's own limits decide, because a try that the page repeats by itself is not a failure yet.
  useEffect(() => {
    if (!launch || !['loading', 'unsure'].includes(loading.stage) || load?.status !== 'stuck' || telemetryRef.current?.attempt !== launch.attempt) return;
    handleStageTelemetry(load.stage === 'warm' ? 'unsure' : 'stuck', load);
  }, [launch, loading.stage, load, handleStageTelemetry]);
  // The screen itself is what counts: whatever put it up, someone sees it, so it is always reported.
  useEffect(() => {
    const record = telemetryRef.current;
    if (!launch || loading.stage !== 'stuck' || record?.attempt !== launch.attempt || record.hidden || record.failedAs === 'stuck') return;
    handleStageTelemetry('stuck', !loading.errorClass && isIncident(load) ? load : failLaunch(loading.errorClass || 'stalled'), loading.evidence);
  }, [launch, loading.stage, loading.errorClass, loading.evidence, load, reopening, failLaunch, handleStageTelemetry]);
  // A game on the screen leaves a note, so that the next visit can tell when the device closed the page under it.
  const playing = Boolean(launch) && loading.stage === 'ready';
  useEffect(() => {
    const record = telemetryRef.current;
    if (!playing || !record) return undefined;
    const {launchId, game, group, packageDigest: version, trace} = record;
    return startPlaying({launchId, game, group, packageDigest: version, trace});
  }, [playing, launch]);
  const stageLoaded = useCallback(() => {
    frameLoaded();
    trackerRef.current?.stage('warm');
    handleStageTelemetry('loaded');
  }, [frameLoaded, handleStageTelemetry]);
  const [slowId, setSlowId] = useState(null);
  useEffect(() => {
    if (!openingId) {
      setSlowId(null);
      return undefined;
    }
    const timer = setTimeout(() => setSlowId(openingId), SLOW_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [openingId]);

  // A request that a launch has taken over ends with that launch instead.
  const cancelWarming = useCallback((keep) => {
    for (const [cacheKey, entry] of warmingRef.current) {
      if (entry === keep) continue;
      if (!entry.taken) entry.controller.abort();
      warmingRef.current.delete(cacheKey);
    }
  }, []);

  useEffect(() => {
    launchCacheRef.current.clear();
    cancelWarming();
    warmedRef.current.clear();
  }, [cancelWarming, session?.user?.id, bundle?.version]);

  useEffect(() => () => {
    openingRef.current?.abort();
    openingRef.current = null;
    cancelWarming();
  }, [cancelWarming]);

  // Fetches the scripts most games share while the child is still choosing, from a page on the games' own origin.
  const [warmUrl, setWarmUrl] = useState(null);
  const preload = Array.isArray(bundle?.kids_preload) ? bundle.kids_preload.join() : '';
  useEffect(() => {
    if (!preload) return undefined;
    const timer = setTimeout(() => setWarmUrl(`${playerAssetUrl('/arcade/w/kids-warm')}#${preload}`), WARM_AFTER_MS);
    return () => clearTimeout(timer);
  }, [preload]);

  const accessToken = useCallback(async () => {
    const cached = freshJwtToken(session?.access_token);
    if (cached) return cached;
    let timer = null;
    try {
      const result = await Promise.race([
        supabase.auth.getSession(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), SESSION_CHECK_LIMIT_MS);
        }),
      ]);
      const token = result?.data?.session?.access_token;
      if (token) return token;
      throw Object.assign(new Error('Sign in to open member games.'), {errorClass: 'auth_expired'});
    } catch (err) {
      if (err?.message === 'timeout' && session?.access_token) return session.access_token;
      throw err?.message === 'timeout'
        ? Object.assign(new Error('Sign in check is taking too long. Tap to try again.'), {errorClass: 'timeout'})
        : err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }, [session, supabase]);

  const refreshToken = useCallback(async () => {
    if (typeof supabase?.auth?.refreshSession !== 'function') return null;
    let timer = null;
    try {
      const result = await Promise.race([
        supabase.auth.refreshSession(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), SESSION_CHECK_LIMIT_MS);
        }),
      ]);
      return result?.data?.session?.access_token || null;
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }, [supabase]);

  const request = useCallback(async (path, method = 'GET', body, {retries = 0, timeoutMs = ATTEMPT_LIMIT_MS, ids, onMeta, note = () => {}, signal} = {}) => {
    const headers = body === undefined ? {} : {'Content-Type': 'application/json'};
    const isGuestPath = path.startsWith('guest/');
    let token = null;
    if (!isGuestPath) {
      token = await accessToken();
      headers.Authorization = 'Bearer ' + token;
    }
    const endpoint = path.startsWith('/') ? path : '/arcade/' + path;
    const url = api + endpoint;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    let lastError;
    let refreshed = false;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      signal?.throwIfAborted();
      const controller = new AbortController();
      const callOff = () => controller.abort();
      signal?.addEventListener('abort', callOff);
      let timer = null;
      const sentId = ids?.next();
      if (sentId) onMeta?.({requestId: sentId});
      try {
        const response = await Promise.race([
          fetch(url, {
            method,
            headers: sentId ? {...headers, 'X-Request-ID': sentId} : headers,
            ...(payload === undefined ? {} : {body: payload}),
            signal: controller.signal,
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              const timeoutError = new Error('Request timed out.');
              timeoutError.code = 'timeout';
              reject(timeoutError);
            }, timeoutMs);
          }),
        ]);
        const requestId = response.headers?.get?.('x-request-id') || null;
        if (requestId && onMeta) onMeta({requestId});
        note(response.ok ? 'ok' : String(response.status));
        if (response.ok) return await response.json();
        const err = await response.json().catch(() => ({}));
        const error = new Error(typeof err.detail === 'string' ? err.detail : 'Could not complete request.');
        error.status = response.status;
        if (requestId) error.requestId = requestId;
        if (!isGuestPath && response.status === 401) {
          if (!refreshed) {
            refreshed = true;
            const fresh = await refreshToken();
            note(fresh && fresh !== token ? '401 refreshed' : '401 not refreshed');
            if (fresh && fresh !== token) {
              token = fresh;
              headers.Authorization = 'Bearer ' + fresh;
              attempt -= 1;
              continue;
            }
          }
          error.errorClass = 'auth_expired';
        }
        if (attempt < retries && RETRYABLE_STATUSES.has(response.status)) {
          lastError = error;
          await new Promise((resolve) => { setTimeout(resolve, RETRY_DELAY_MS); });
          continue;
        }
        throw error;
      } catch (err) {
        lastError = err;
        if (!err?.status) note(err?.code === 'timeout' ? 'timeout' : err?.name);
        const transient = !isOffline() && !err?.status && (err?.code === 'timeout' || err?.name === 'AbortError' || err instanceof TypeError);
        if (attempt < retries && transient) {
          await new Promise((resolve) => { setTimeout(resolve, RETRY_DELAY_MS); });
          continue;
        }
        throw err;
      } finally {
        signal?.removeEventListener('abort', callOff);
        if (timer) clearTimeout(timer);
      }
    }
    throw lastError;
  }, [accessToken, api, refreshToken]);

  const retryShelf = useCallback(() => {
    setNotice(null);
    setShelfRetry((n) => n + 1);
  }, []);

  // The shelf that never came shows a code too, so that is told as well.
  useEffect(() => {
    if (bundle || shelfLoad?.status !== 'stuck') return;
    const held = shelfTelemetryRef.current;
    const record = held?.trace === shelfLoad.trace ? held : newShelfRecord(shelfLoad, shelfRetry);
    if (record.photoCode) return;
    record.photoCode = shelfLoad.code;
    shelfTelemetryRef.current = record;
    sendLoadTelemetry(record, 'shelf_error', {error: 'shelf stuck'});
  }, [bundle, sendLoadTelemetry, shelfLoad, shelfRetry]);

  // Load Kids games catalog + profile-level kids settings + optional Kids Fridge items
  useEffect(() => {
    const tracker = beginShelf();
    if (session === undefined) {
      tracker.stage('auth');
      return;
    }
    let cancelled = false;
    tracker.stage('manifest', {label: 'Loading the games…'});
    const ids = traceIds(tracker.trace);
    const shelfRecord = !guest && !visitMetaRef.current?.shelfReported ? newShelfRecord(tracker, shelfRetry) : null;
    if (shelfRecord) {
      shelfTelemetryRef.current = shelfRecord;
      if (!hadCachedBundleRef.current) {
        writePendingLoad({launchId: shelfRecord.launchId, game: '_shelf', entrySource: 'shelf', group: 'kids', startedAt: Date.now(), retries: shelfRetry, trace: ids.trace});
      }
    }
    (async () => {
      try {
        if (guest) {
          const cat = await request('guest/catalog', 'GET', undefined, {retries: 1});
          if (!cancelled) {
            tracker.ready();
            setBundle(cat);
            setNotice(null);
            setFridgeItems([]);
            setHasPokemon(false);
            saveCachedBundle([]);
          }
          return;
        }
        const fridge = request('/fridge/library', 'GET', undefined, {ids}).then((library) => {
          const items = library?.items || [];
          const pokemon = items.some(isPokemonLibrary);
          if (!cancelled) {
            setFridgeItems(items.filter(isKidsFridgeLibrary));
            setHasPokemon(pokemon);
          }
          return pokemon;
        }).catch(() => null);
        const [pkg, prof] = await Promise.all([
          request(preview ? 'package?v=' + preview : 'package', 'GET', undefined, {
            retries: 1,
            ids,
            onMeta: ({requestId}) => { if (shelfRecord) shelfRecord.requestId = requestId; },
            note: (said) => shelfRecord?.trail.add('shelf', said),
          }),
          request('profile', 'GET', undefined, {ids}).catch(() => null),
        ]);
        if (cancelled) return;
        tracker.ready();
        setBundle(pkg);
        setNotice(null);
        if (shelfRecord) {
          shelfRecord.completed = true;
          shelfRecord.readyMs = Math.max(0, performance.now());
          shelfRecord.packageDigest = packageDigest(pkg?.version);
          if (!telemetryRef.current || telemetryRef.current.completed) writePendingLoad(null);
          visitMetaRef.current.shelfReported = true;
          sendLoadTelemetry(shelfRecord, 'ready', {cache: hadCachedBundleRef.current ? 'hit' : 'miss'});
        }
        const games = pkg.games || [];
        const owner = session?.user?.id;
        if (!preview) {
          saveCachedBundle(games.filter(isKidsGame), owner);
          void fridge.then((pokemon) => {
            if (!cancelled && pokemon) saveCachedBundle(games.filter((game) => isKidsGame(game) || game.id === POKEMON), owner);
          });
        }
        if (!editedRef.current && prof?.kids && typeof prof.kids === 'object') {
          const merged = {...DEFAULT_KIDS_SETTINGS, ...prof.kids};
          setKidsSettings(merged);
          saveLocalPrefs(merged);
        }
      } catch (err) {
        if (!cancelled) {
          const incident = failShelf(errorClassOf(err));
          const record = shelfRecord || newShelfRecord(tracker, shelfRetry);
          record.completed = true;
          record.readyMs = Math.max(0, performance.now());
          record.photoCode = incident.code;
          if (err?.requestId) record.requestId = err.requestId;
          record.fault = faultOf(err);
          sendLoadTelemetry(record, 'shelf_error', {error: String(err?.message || 'shelf failed').slice(0, 160)});
          setNotice((prev) => prev || {
            text: incident.errorClass === 'offline'
              ? 'No internet right now. Check Wi-Fi, then try again.'
              : incident.errorClass === 'auth_expired'
                ? 'Grown-ups: hold Parents to sign in again.'
                : 'The games did not load this time. You can try again.',
            incident,
            retry: retryShelf,
          });
        }
      }
    })();
    return () => { cancelled = true; };
  }, [preview, session, guest, request, sendLoadTelemetry, shelfRetry, retryShelf, beginShelf, failShelf]);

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
        const incident = failLaunch('game_error');
        const rec = telemetryRef.current;
        if (rec) {
          rec.completed = true;
          rec.photoCode = incident.code;
          rec.trail.add('failed', 'the classic player stopped');
          writePendingLoad(null);
          sendLoadTelemetry(rec, 'stuck', {error: 'game_error'});
        }
        setNotice({
          text: 'The game stopped. You can try again or pick another game.',
          incident,
          retry: () => retryGameRef.current(launch.source),
        });
        setLaunch(null);
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [launch, frameOrigin, kidsSettings.muted, failLaunch, sendLoadTelemetry]);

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
      setNotice({text: err?.message || 'Saved locally (profile sync failed).'});
    } finally {
      setSavingPrefs(false);
    }
  }, [guest, request]);

  const warmGame = useCallback((game) => {
    if (guest || !game?.id || game.kind !== 'web_bundle') return;
    const cacheKey = `${session?.user?.id || 'guest'}:${bundle?.version || ''}:${game.id}`;
    const existing = launchCacheRef.current.get(cacheKey);
    if (existing && (!existing.expires_at || existing.expires_at * 1000 - Date.now() > TICKET_BUFFER_MS)) return;
    if (warmingRef.current.has(cacheKey)) return;
    const ids = traceIds();
    const entry = {ids, requestId: null, controller: new AbortController()};
    entry.pending = request('sessions', 'POST', {game: game.id, version: bundle?.preview_digest}, {
      retries: 1,
      ids,
      signal: entry.controller.signal,
      onMeta: ({requestId}) => { entry.requestId = requestId; },
    })
      .then((next) => {
        // A late answer must not replace the ticket of a newer request.
        if (warmingRef.current.get(cacheKey) !== entry) return next;
        if (next?.kind === 'web_bundle' && typeof next.launch_url === 'string') {
          launchCacheRef.current.set(cacheKey, next);
          warmedRef.current.set(cacheKey, entry);
        }
        return next;
      })
      .finally(() => {
        if (warmingRef.current.get(cacheKey) === entry) warmingRef.current.delete(cacheKey);
      });
    entry.pending.catch(() => {});
    warmingRef.current.set(cacheKey, entry);
  }, [bundle?.version, bundle?.preview_digest, guest, request, session?.user?.id]);

  const playGame = useCallback(async (game, {fresh = false, immediateCover = false, retries = 0, entrySource = 'direct', how = 'tap'} = {}) => {
    if (openingRef.current) return;
    const opening = new AbortController();
    openingRef.current = opening;
    setOpeningId(game.id);
    if (immediateCover) setSlowId(game.id);
    setNotice(null);
    setFailure(null);
    const cacheKey = `${session?.user?.id || 'guest'}:${bundle?.version || ''}:${game.id}`;
    if (fresh) for (const cache of [launchCacheRef, warmedRef]) cache.current.delete(cacheKey);
    const warming = guest || fresh ? null : warmingRef.current.get(cacheKey);
    cancelWarming(warming);
    const early = [warming, warmedRef.current.get(cacheKey)].find((entry) => entry && !entry.taken);
    if (early) early.taken = true;
    if (warming) opening.signal.addEventListener('abort', () => warming.controller.abort());
    const ids = early?.ids || traceIds();
    const tracker = beginLaunch({trace: ids.trace});
    trackerRef.current = tracker;
    const tapAt = performance.now();
    const group = game.id === POKEMON ? 'handheld' : 'kids';
    const record = {
      launchId: makeLaunchId(),
      stageTimes: tracker.stageTimes,
      game: game.id,
      entrySource,
      group,
      requestId: early?.requestId || null,
      trace: ids.trace,
      photoCode: null,
      packageDigest: packageDigest(bundle?.version),
      tapAt,
      sessionMs: null,
      htmlMs: null,
      readyMs: null,
      firstFrameMs: null,
      checks: null,
      failedAs: null,
      attempt: null,
      trail: createTrail(tapAt),
      incidentsSent: new Set(),
      quarter: 0,
      hidden: false,
      retries,
      completed: false,
      sentFinal: false,
    };
    telemetryRef.current = record;
    record.trail.add(how, retries ? `${game.id} try ${retries + 1}` : game.id);
    writePendingLoad({
      launchId: record.launchId,
      game: record.game,
      entrySource,
      group,
      packageDigest: record.packageDigest,
      startedAt: Date.now(),
      retries,
      trace: record.trace,
    });
    try {
      const cached = !guest && !fresh ? launchCacheRef.current.get(cacheKey) : null;
      const validCached = cached && cached.kind === 'web_bundle' && typeof cached.launch_url === 'string'
        && (!cached.expires_at || cached.expires_at * 1000 - Date.now() > TICKET_BUFFER_MS)
        ? cached
        : null;
      const warmed = validCached ? null : warming;
      record.trail.add('session', validCached ? 'cached' : warmed ? 'already asked' : 'ask');
      const endpoint = guest ? 'guest/sessions' : 'sessions';
      let limitTimer = null;
      const sessionStart = performance.now();
      const sessionPromise = validCached
        ? Promise.resolve(validCached)
        : Promise.race([
          warmed?.pending || request(endpoint, 'POST', {game: game.id, version: bundle?.preview_digest}, {
            retries: 1,
            ids,
            signal: opening.signal,
            onMeta: ({requestId}) => { record.requestId = requestId; },
            note: (said) => record.trail.add('session', said),
          }),
          new Promise((_, reject) => {
            opening.signal.addEventListener('abort', () => reject(opening.signal.reason));
            limitTimer = setTimeout(() => {
              const err = new Error(`${game.title} is taking too long. Tap it to try again.`);
              err.code = 'timeout';
              reject(err);
            }, SESSION_LIMIT_MS);
          }),
        ]).finally(() => { if (limitTimer) clearTimeout(limitTimer); });
      const next = await sessionPromise;
      if (opening.signal.aborted) return;
      record.sessionMs = validCached ? 0 : Math.max(0, performance.now() - sessionStart);
      if (warmed) record.requestId = warmed.requestId;
      if (!guest && next?.kind === 'web_bundle' && typeof next.launch_url === 'string') {
        launchCacheRef.current.set(cacheKey, next);
      }
      attemptRef.current += 1;
      const attempt = attemptRef.current;
      record.attempt = attempt;
      quietKidsSound(SHELF_SOUND_TAIL_MS);
      tracker.stage('download', {label: `Opening ${game.title}…`});
      record.trail.add('frame', 'mounted');
      if (next?.kind === 'web_bundle' && typeof next.launch_url === 'string') {
        const embed = new URL(next.launch_url, location.href);
        if (/^\/arcade\/w\/[^/]+\/$/.test(embed.pathname)) embed.searchParams.set('cz_frame', record.trace);
        if (game.id === POKEMON) {
          embed.searchParams.set('kids', '1');
          embed.hash = webBundleHash(next);
        } else if (next.profile_token) {
          embed.hash = `profile=${encodeURIComponent(next.profile_token)}`;
        }
        setLaunch({
          ...next,
          attempt,
          source: game,
          title: game.title,
          embed_url: embed.href,
        });
      } else {
        setLaunch({...next, attempt, source: game, title: game.title});
      }
    } catch (err) {
      // A request that never answered must not be waited for again on the next tap.
      warming?.controller.abort();
      if (warming && warmingRef.current.get(cacheKey) === warming) warmingRef.current.delete(cacheKey);
      if (opening.signal.aborted) return;
      record.completed = true;
      writePendingLoad(null);
      record.sessionMs = Math.max(0, performance.now() - tapAt);
      const isTimeout = err?.code === 'timeout' || err?.name === 'AbortError';
      record.requestId = err?.requestId || warming?.requestId || record.requestId;
      const incident = failLaunch(isTimeout ? 'timeout' : errorClassOf(err));
      record.photoCode = incident.code;
      record.fault = faultOf(err);
      record.trail.add('failed', incident.errorClass);
      sendLoadTelemetry(record, isTimeout ? 'session_timeout' : 'session_error', {
        error: String(err?.message || 'launch failed').slice(0, 160),
      });
      setNotice({
        text: incident.errorClass === 'offline'
          ? 'No internet right now. Check Wi-Fi, then try again.'
          : incident.errorClass === 'auth_expired'
            ? 'Grown-ups: hold Parents to sign in again.'
            : isTimeout
              ? `${game.title} is taking too long. Tap it to try again.`
              : 'The game did not open this time. You can try again.',
        incident: {
          ...incident,
          details: describeLaunch({signedIn: !guest, ...record, sessionMs: null, waitedMs: record.sessionMs, error: incident.errorClass}),
        },
        retry: () => retryGameRef.current(game),
      });
    } finally {
      if (openingRef.current === opening) {
        openingRef.current = null;
        setOpeningId(null);
        setSlowId(null);
      }
    }
  }, [bundle?.version, bundle?.preview_digest, guest, beginLaunch, cancelWarming, failLaunch, request, sendLoadTelemetry, session?.user?.id]);

  const retryGame = useCallback((game, how = 'retry') => {
    const retries = (telemetryRef.current?.retries || 0) + 1;
    void playGame(game, {fresh: true, immediateCover: true, retries, entrySource: 'retry', how});
  }, [playGame]);
  retryGameRef.current = retryGame;

  const resumeRef = useRef(undefined);
  useEffect(() => {
    if (resumeRef.current === undefined) resumeRef.current = takeResume();
    const resume = resumeRef.current;
    if (!resume || !bundle || session === undefined) return;
    if (resume.who !== (session?.user?.id || null)) {
      resumeRef.current = null;
      return;
    }
    // Only what this child may tap on the shelf.
    const game = visibleGames.find(({id}) => id === resume.game);
    if (!game) return;
    resumeRef.current = null;
    void playGame(game, {fresh: true, immediateCover: true, retries: resume.retries, entrySource: 'retry', how: 'page-reopened'});
  }, [bundle, session, playGame, visibleGames]);

  const openFridgeItem = useCallback(async (item) => {
    setNotice(null);
    const ticket = (libraryId) => request(`/fridge/library/${encodeURIComponent(libraryId)}/ticket`, 'POST', {})
      .then((answer) => answer.base_url);
    try {
      if (!(await openEntry(ticket, item))) setNotice({text: NO_CONTENT_ORIGIN});
    } catch (err) {
      setNotice({text: err?.message || 'Could not open this Fridge pack.'});
    }
  }, [request]);

  const clearExitPointer = useCallback((startCooldown = false) => {
    clearExitPointerRef.current?.();
    clearExitPointerRef.current = null;
    exitPointerRef.current = null;
    if (startCooldown) exitedAtRef.current = performance.now();
  }, []);

  useEffect(() => () => clearExitPointer(false), [clearExitPointer]);

  const exitGame = useCallback((pointerId) => {
    clearExitPointer(false);
    exitedAtRef.current = performance.now();
    if (typeof pointerId === 'number') {
      exitPointerRef.current = pointerId;
      const release = (event) => {
        if (event && event.pointerId !== pointerId) return;
        clearExitPointer(true);
      };
      const fallback = setTimeout(() => clearExitPointer(false), EXIT_POINTER_FALLBACK_MS);
      window.addEventListener('pointerup', release, true);
      window.addEventListener('pointercancel', release, true);
      clearExitPointerRef.current = () => {
        clearTimeout(fallback);
        window.removeEventListener('pointerup', release, true);
        window.removeEventListener('pointercancel', release, true);
      };
    }
    openingRef.current?.abort();
    openingRef.current = null;
    cancelWarming();
    setOpeningId(null);
    setSlowId(null);
    if (telemetryRef.current && !telemetryRef.current.completed && !telemetryRef.current.sentFinal) {
      telemetryRef.current.abandonedMs = Math.max(0, performance.now() - telemetryRef.current.tapAt);
      sendLoadTelemetry(telemetryRef.current, 'aborted');
    }
    writePendingLoad(null);
    endLaunch();
    setLaunch(null);
    setNotice(null);
  }, [cancelWarming, clearExitPointer, endLaunch, sendLoadTelemetry]);

  const isPostExitClickThrough = useCallback(() => {
    if (exitPointerRef.current !== null) return true;
    const elapsed = performance.now() - exitedAtRef.current;
    return elapsed >= 0 && elapsed < EXIT_CLICK_GUARD_MS;
  }, []);

  const playFromShelf = useCallback((game, options) => {
    if (isPostExitClickThrough()) return;
    return playGame(game, options);
  }, [isPostExitClickThrough, playGame]);

  const warmFromShelf = useCallback((game) => {
    if (isPostExitClickThrough()) return;
    warmGame(game);
  }, [isPostExitClickThrough, warmGame]);

  const blockPostExitTileClick = useCallback((event) => {
    if (!isPostExitClickThrough()) return;
    if (event.target?.closest?.('button[aria-label^="Play "]')) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, [isPostExitClickThrough]);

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

  const shelfStuck = !bundle && shelfLoad?.status === 'stuck' && {
    text: 'The games are taking a while.',
    incident: shelfLoad,
    retry: session === undefined ? () => window.location.reload() : retryShelf,
  };
  const trouble = notice || shelfStuck;
  let message = trouble ? trouble.text : '';
  if (!message && !bundle) message = 'Loading the games…';
  if (!message && bundle && visibleGames.length === 0) {
    if (guest) message = 'Grown-ups: hold Parents to open the games.';
    else if (allKidsGames.length > 0) message = 'Grown-ups: every game is hidden. Hold Parents to change the age or turn games back on.';
    else message = 'Grown-ups: no Kids games are published yet.';
  }

  const waiting = !launch && slowId && allKidsGames.find(({id}) => id === slowId);
  const reopen = useCallback((byItself) => {
    if (!launch) return false;
    const retries = telemetryRef.current?.retries || 0;
    // Another frame may get what this one did not. Only escalate on a tap after trying a fresh ticket.
    const silentRetry = !byItself && (loading.stage === 'unsure' || loading.silent) && retries > 0;
    if (!loading.blank && !silentRetry) return false;
    const leaving = () => {
      const record = telemetryRef.current;
      if (!byItself || !record) return;
      record.hidden = true;
      tellHiddenRetry(record);
    };
    return reopenPage(launch.source.id, {who: session?.user?.id || null, byItself, retries: retries + 1, leaving});
  }, [launch, loading.blank, loading.silent, loading.stage, session?.user?.id, tellHiddenRetry]);
  // Before the effect that reports a failure, which leaves a hidden retry alone.
  useLayoutEffect(() => {
    if (loading.stage === 'stuck' && reopen(true)) setReopening(true);
  }, [loading.stage, reopen]);
  useEffect(() => {
    if (!reopening) return undefined;
    // The page did not go away, so now the failure is on the screen.
    const timer = setTimeout(() => {
      if (telemetryRef.current) telemetryRef.current.hidden = false;
      setReopening(false);
    }, REOPEN_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [reopening]);
  const reportRetry = useCallback((record) => {
    if (!record?.photoCode || isAutomated()) return;
    sender.emit({trace: record.trace, game: record.game, surface: 'kids', stage: decodePhotoCode(record.photoCode).stage, status: 'retry'});
  }, []);
  const retryLaunch = useCallback(() => {
    reportRetry(telemetryRef.current);
    const game = launch?.source || waiting;
    if (!game || reopen(false)) return;
    exitGame();
    retryGame(game);
  }, [exitGame, launch, reopen, reportRetry, retryGame, waiting]);

  // Retry a missing page or startup script once before showing the failure. Never restart a game in progress.
  useLayoutEffect(() => {
    if (!launch || loading.stage !== 'stuck' || !(loading.scriptMissing || loading.silent) || navigator.onLine === false) return;
    const record = telemetryRef.current;
    if (!record || record.completed || record.retries !== 0) return;
    tellHiddenRetry(record, loading.errorClass);
    exitGame();
    retryGame(launch.source, 'auto-retry');
  }, [launch, loading.stage, loading.scriptMissing, loading.silent, loading.errorClass, exitGame, retryGame, tellHiddenRetry]);

  const [nudge, setNudge] = useState(0);
  const gameLoading = reopening ? {stage: 'opening', at: 0, more: 'We are trying again.'}
    : loading.stage === 'stuck' ? {...loading, more: loading.midPlay ? 'The game stopped. You can try again.' : 'The game did not open this time. You can try again.'} : loading;
  const locked = Boolean(launch) && kidsSettings.hold_to_exit && ['ready', 'unsure'].includes(loading.stage);
  const homeLocked = kidsSettings.hold_to_exit && loading.stage !== 'stuck';
  useGameEntry(Boolean(launch || openingId), () => {
    if (locked) setNudge((count) => count + 1);
    else exitGame();
    return !locked;
  });

  return (
    <div className="kids-shell">
      {/* ACTIVE GAME STAGE */}
      {launch && (
        <div className="kids-stage" role="region" aria-label={launch.title || 'Game'}>
          <iframe
            key={`${launch.embed_url || launch.id}:${launch.attempt || 0}`}
            ref={frameRef}
            className="kids-frame"
            title={`${launch.title || launch.game} game`}
            src={frameSource}
            onLoad={() => { stageLoaded(); sendMute(); }}
            allow="autoplay; fullscreen; gamepad"
          />
          {!['ready', 'unsure'].includes(loading.stage) && (
            <GameLoading game={launch.source} loading={gameLoading} art={<GameArt id={launch.source.id} />} muted={kidsSettings.muted} onRetry={retryLaunch}>
              {!reopening && failure && <KidsReport key={failure.code} {...failure} />}
            </GameLoading>
          )}
          {loading.stage === 'unsure' && (
            <div className="kids-retry" role="status">
              <span>Is the game still loading?</span>
              <button type="button" className="kids-pill" disabled={Boolean(openingId)} onClick={retryLaunch}>Try again</button>
              {failure && <KidsReport key={failure.code} {...failure} />}
            </div>
          )}
          <HoldButton
            requireHold={homeLocked}
            nudge={nudge}
            onComplete={exitGame}
            className="kids-exit-btn"
            ariaLabel={homeLocked ? 'Hold to go back to Cozy Kids' : 'Back to Cozy Kids'}
            icon={Home}
            says="to go home"
          >
            <Home size={21} className="kids-exit-glyph" aria-hidden="true" />
            <span className="kids-exit-tip">{homeLocked ? 'Hold' : 'Home'}</span>
          </HoldButton>
        </div>
      )}

      {/* KID-SAFE SHELF */}
      {!launch && (
        <main className="kids-launcher" onClickCapture={blockPostExitTileClick}>
          <PackagePreview bundle={bundle} unavailable={Boolean(preview && (guest || (!bundle && trouble)))} />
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
            onPlay={playFromShelf}
            onWarm={warmFromShelf}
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
                onComplete={() => setParentOpen(true)}
                className="kids-parent-hold"
                ariaLabel="Hold for Parents"
                icon={Lock}
                says="for Parents"
                buttonRef={parentButtonRef}
              >
                <Lock size={15} className="kids-parent-glyph" aria-hidden="true" />
                <span className="kids-parent-label">Parents</span>
              </HoldButton>
            </div>
          </header>

          {message && (
            <div className="kids-notice" role="status">
              {!bundle && !trouble && <span className="kids-loading-wheel" aria-hidden="true" />}
              <span>{message}</span>
              {trouble?.retry && <button type="button" className="kids-pill" onClick={() => {
                reportRetry(trouble.incident?.trace === shelfTelemetryRef.current?.trace ? shelfTelemetryRef.current : telemetryRef.current);
                trouble.retry();
              }}>Try again</button>}
              {trouble?.incident && <KidsReport key={trouble.incident.code} {...trouble.incident} />}
            </div>
          )}
        </main>
      )}

      {waiting && (
        <div className="kids-stage" role="region" aria-label={waiting.title}>
          <GameLoading
            game={waiting}
            loading={{stage: 'opening', at: 0, again: load?.status === 'slow'}}
            art={<GameArt id={waiting.id} />}
            muted={kidsSettings.muted}
            onRetry={retryLaunch}
          />
          <button type="button" className="kids-exit-btn" aria-label="Back to Cozy Kids" onClick={() => exitGame()}>
            <Home size={21} className="kids-exit-glyph" aria-hidden="true" />
            <span className="kids-exit-tip">Home</span>
          </button>
        </div>
      )}
      {warmUrl && <iframe className="kids-warm" title="Getting games ready" src={warmUrl} hidden aria-hidden="true" tabIndex={-1} />}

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
                  <small>Require holding Home for {HOLD_MS / 1000}s so toddlers don&rsquo;t leave mid-game.</small>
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

function KidsReport({code, at, details = []}) {
  const [device] = useState(deviceLine);
  const [copied, setCopied] = useState(false);
  const stamp = stampFor({code, at});
  const text = [stamp.text, ...details, device].join('\n');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // A screenshot still carries the same report when clipboard access is unavailable.
    }
  };
  return (
    <button type="button" className="kids-incident" onClick={copy} aria-label={`Copy game report ${code}`}>
      <IncidentQR stamp={stamp} />
      {copied && <span role="status">Copied</span>}
    </button>
  );
}
