import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {Home, Lock, Volume2, VolumeX, X} from 'lucide-react';
import {registerPageAgent} from '@/components/ui/agent';
import {useSupabase} from '../contexts/SupabaseContext';
import {useArcadeSession} from './useArcadeSession.js';
import {SignInLink} from './ArcadeSignIn.jsx';
import {getUrl} from '../api';
import KidsMeadow from './KidsMeadow.jsx';
import {GameArt, POKEMON} from './kidsArt.jsx';
import {playerAssetUrl, playerBase, webBundleHash} from './playerOrigin.js';
import {KIDS_SOUNDS, playInSilentMode, quietKidsSound, setKidsMuted} from './kidsSounds.js';
import {NO_CONTENT_ORIGIN, openEntry} from '../fridge/fridgeContent.js';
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
const OPENING_MS = 250;
const OPEN_LIMIT_MS = 20000;
const READY_LIMIT_MS = 8000;
const SLOW_MS = 1200;
const SLOWER_MS = 7000;
const SESSION_LIMIT_MS = 30000;
const ATTEMPT_LIMIT_MS = 12000;
const SESSION_CHECK_LIMIT_MS = 6000;
const RETRY_DELAY_MS = 400;
const TICKET_BUFFER_MS = 60 * 60 * 1000;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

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

function makeLaunchId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : ((r & 0x3) | 0x8)).toString(16);
  });
}

function connectionType() {
  try {
    const type = navigator?.connection?.effectiveType;
    return ['4g', '3g', '2g', 'slow-2g'].includes(type) ? type : 'unknown';
  } catch {
    return 'unknown';
  }
}

function browserLabel() {
  try {
    const ua = navigator?.userAgent || '';
    const match = /(Edg|OPR|Firefox)\/(\d+)/.exec(ua) || /(Chrome|CriOS|FxiOS)\/(\d+)/.exec(ua)
      || /(Version)\/(\d+).*Safari/.exec(ua);
    if (!match) return undefined;
    const names = {Edg: 'Edge', OPR: 'Opera', CriOS: 'Chrome iOS', FxiOS: 'Firefox iOS', Version: 'Safari'};
    return `${names[match[1]] ?? match[1]} ${match[2]}`;
  } catch {
    return undefined;
  }
}

function classifyCache(requestCount, cachedCount) {
  if (cachedCount > 0 && requestCount === 0) return 'hit';
  if (cachedCount > 0 && requestCount > 0) return 'partial';
  if (requestCount > 0) return 'miss';
  return 'unknown';
}

function navigationType() {
  try {
    const entry = performance?.getEntriesByType?.('navigation')?.[0];
    const type = entry?.type;
    if (['navigate', 'reload', 'back_forward', 'prerender'].includes(type)) return type;
  } catch {
    // Ignore restricted performance APIs.
  }
  return 'unknown';
}

function readPendingLoad() {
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
  try {
    if (entry) localStorage.setItem(PENDING_LOAD_KEY, JSON.stringify(entry));
    else localStorage.removeItem(PENDING_LOAD_KEY);
  } catch {
    // Ignore restricted storage frames.
  }
}

function recordVisitAndCountReloads(navType, hadInterruptedLoad) {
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

function loadCachedBundle() {
  try {
    const games = JSON.parse(localStorage.getItem(CATALOG_KEY));
    return Array.isArray(games) && games.length > 0 ? {games} : null;
  } catch {
    return null;
  }
}

function saveCachedBundle(games) {
  try {
    if (games.length > 0) localStorage.setItem(CATALOG_KEY, JSON.stringify(games));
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
function useStage(launch, frameRef, frameOrigin, onTelemetry) {
  const [stage, setStage] = useState('opening');
  useLayoutEffect(() => {
    setStage('opening');
    if (!launch) return undefined;
    const receive = (event) => {
      if (event.origin !== frameOrigin || event.source !== frameRef.current?.contentWindow) return;
      const {type} = event.data || {};
      if (['cozy-game-ready', 'arcade-ready'].includes(type)) {
        setStage('ready');
        onTelemetry?.('ready', event.data);
      } else if (type === 'cozy-game-painted') {
        setStage('ready');
        onTelemetry?.('painted', event.data);
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [launch, frameRef, frameOrigin, onTelemetry]);
  useEffect(() => {
    if (!launch || !['opening', 'loaded'].includes(stage)) return undefined;
    const next = stage === 'opening' ? 'stuck' : 'unsure';
    const timer = setTimeout(() => {
      setStage(next);
      onTelemetry?.(next);
    }, stage === 'opening' ? OPEN_LIMIT_MS : READY_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [launch, stage, onTelemetry]);
  const loaded = useCallback(() => {
    setStage((now) => (now === 'ready' ? now : 'loaded'));
    onTelemetry?.('loaded');
  }, [onTelemetry]);
  return [stage, loaded];
}

export default function KidsArcade() {
  const {supabase} = useSupabase();
  const session = useArcadeSession(supabase);
  const [bundle, setBundle] = useState(loadCachedBundle);
  const hadCachedBundleRef = useRef(Boolean(bundle));
  const [fridgeItems, setFridgeItems] = useState([]);
  const [hasPokemon, setHasPokemon] = useState(() => Boolean(bundle?.games.some(({id}) => id === POKEMON)));
  const [kidsSettings, setKidsSettings] = useState(loadLocalPrefs);
  const [launch, setLaunch] = useState(null);
  const [openingId, setOpeningId] = useState(null);
  const [parentOpen, setParentOpen] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [notice, setNotice] = useState('');
  const [shelfRetry, setShelfRetry] = useState(0);
  const frameRef = useRef(null);
  const openingRef = useRef(false);
  const editedRef = useRef(false);
  const launchCacheRef = useRef(new Map());
  const warmingRef = useRef(new Map());
  const telemetryRef = useRef(null);
  const shelfTelemetryRef = useRef(null);
  const visitMetaRef = useRef(null);
  if (visitMetaRef.current === null) {
    const navType = navigationType();
    const interrupted = readPendingLoad();
    if (interrupted) writePendingLoad(null);
    const reloads = recordVisitAndCountReloads(navType, Boolean(interrupted));
    visitMetaRef.current = {navType, reloads, interrupted, reportedInterrupted: false, shelfReported: false};
  }
  const attemptRef = useRef(0);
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
    if (!record || guest || !session?.access_token) return;
    if (record.sentFinal) return;
    if (outcome === 'painted' || outcome === 'aborted' || outcome === 'reloaded') record.sentFinal = true;
    const visit = visitMetaRef.current;
    const payload = {
      launch_id: record.launchId,
      game: record.game,
      surface: 'kids',
      entry_source: record.entrySource || 'unknown',
      group: record.group || 'unknown',
      outcome,
      retries: record.retries || 0,
      reloads: record.reloads ?? visit?.reloads ?? 0,
      nav_type: record.navType ?? visit?.navType ?? 'unknown',
      connection: connectionType(),
      ...(record.sessionMs !== null && record.sessionMs !== undefined ? {session_ms: Math.round(record.sessionMs)} : {}),
      ...(record.htmlMs !== null && record.htmlMs !== undefined ? {html_ms: Math.round(record.htmlMs)} : {}),
      ...(record.readyMs !== null && record.readyMs !== undefined ? {ready_ms: Math.round(record.readyMs)} : {}),
      ...(record.firstFrameMs !== null && record.firstFrameMs !== undefined ? {first_frame_ms: Math.round(record.firstFrameMs)} : {}),
      ...(record.abandonedMs !== null && record.abandonedMs !== undefined ? {abandoned_ms: Math.round(record.abandonedMs)} : {}),
      ...(record.packageDigest ? {package: record.packageDigest} : {}),
      ...(record.requestId ? {request_id: record.requestId} : {}),
      ...(browserLabel() ? {browser: browserLabel()} : {}),
      ...extra,
    };
    try {
      void fetch(`${api}/arcade/telemetry/load`, {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + session.access_token,
        },
        body: JSON.stringify(payload),
      }).catch(() => {});
    } catch {
      // Telemetry never disrupts gameplay.
    }
  }, [api, guest, session?.access_token]);

  // If the previous visit was refreshed or closed mid-load, report it once signed-in auth is ready.
  useEffect(() => {
    if (guest || !session?.access_token) return;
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
        retries: prev.retries || 0,
        reloads: Math.max(1, visit.reloads),
        navType: visit.navType,
        abandonedMs,
        sentFinal: false,
      },
      'reloaded',
    );
  }, [guest, sendLoadTelemetry, session?.access_token]);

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

  const handleStageTelemetry = useCallback((event, data) => {
    const rec = telemetryRef.current;
    if (!rec) return;
    const elapsed = Math.max(0, performance.now() - rec.tapAt);
    if (event === 'loaded') {
      if (rec.htmlMs === null) rec.htmlMs = elapsed;
      return;
    }
    if (event === 'ready') {
      rec.completed = true;
      writePendingLoad(null);
      if (rec.readyMs === null) rec.readyMs = elapsed;
      sendLoadTelemetry(rec, 'ready');
      return;
    }
    if (event === 'painted') {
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
      sendLoadTelemetry(rec, event);
    }
  }, [sendLoadTelemetry]);

  const [stage, stageLoaded] = useStage(launch, frameRef, frameOrigin, handleStageTelemetry);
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

  useEffect(() => {
    launchCacheRef.current.clear();
    warmingRef.current.clear();
  }, [session?.user?.id, bundle?.version]);

  // Quietly prewarm shared immutable blobs (such as three.js and cozy-kids-boost.js) while the child is in the meadow.
  useEffect(() => {
    const urls = Array.isArray(bundle?.kids_preload) ? bundle.kids_preload : [];
    if (launch || urls.length === 0) return undefined;
    const added = [];
    const inject = () => {
      for (const path of urls) {
        const href = playerAssetUrl(path);
        if (!href) continue;
        const link = document.createElement('link');
        link.rel = 'prefetch';
        link.as = 'script';
        link.href = href;
        document.head.append(link);
        added.push(link);
      }
    };
    const timer = setTimeout(inject, 300);
    return () => {
      clearTimeout(timer);
      added.forEach((link) => link.remove());
    };
  }, [bundle?.kids_preload, launch]);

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
      throw new Error('Sign in to open member games.');
    } catch (err) {
      if (err?.message === 'timeout' && session?.access_token) return session.access_token;
      throw err?.message === 'timeout' ? new Error('Sign in check is taking too long. Tap to try again.') : err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }, [session, supabase]);

  const request = useCallback(async (path, method = 'GET', body, {retries = 0, timeoutMs = ATTEMPT_LIMIT_MS, onMeta} = {}) => {
    const headers = body === undefined ? {} : {'Content-Type': 'application/json'};
    const isGuestPath = path.startsWith('guest/');
    if (!isGuestPath) {
      headers.Authorization = 'Bearer ' + (await accessToken());
    }
    const endpoint = path.startsWith('/') ? path : '/arcade/' + path;
    const url = api + endpoint;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      let timer = null;
      try {
        const response = await Promise.race([
          fetch(url, {
            method,
            headers,
            ...(payload === undefined ? {} : {body: payload}),
            ...(controller ? {signal: controller.signal} : {}),
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              controller?.abort();
              const timeoutError = new Error('Request timed out.');
              timeoutError.code = 'timeout';
              reject(timeoutError);
            }, timeoutMs);
          }),
        ]);
        const requestId = response.headers?.get?.('x-request-id') || null;
        if (requestId && onMeta) onMeta({requestId});
        if (response.ok) return response.json();
        const err = await response.json().catch(() => ({}));
        const error = new Error(typeof err.detail === 'string' ? err.detail : 'Could not complete request.');
        error.status = response.status;
        if (requestId) error.requestId = requestId;
        if (attempt < retries && RETRYABLE_STATUSES.has(response.status)) {
          lastError = error;
          await new Promise((resolve) => { setTimeout(resolve, RETRY_DELAY_MS); });
          continue;
        }
        throw error;
      } catch (err) {
        lastError = err;
        const transient = !err?.status && (err?.code === 'timeout' || err?.name === 'AbortError' || err instanceof TypeError);
        if (attempt < retries && transient) {
          await new Promise((resolve) => { setTimeout(resolve, RETRY_DELAY_MS); });
          continue;
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw lastError;
  }, [accessToken, api]);

  // Load Kids games catalog + profile-level kids settings + optional Kids Fridge items
  useEffect(() => {
    if (session === undefined) return;
    let cancelled = false;
    const shelfRecord = !guest && !visitMetaRef.current?.shelfReported
      ? {
        launchId: makeLaunchId(),
        game: '_shelf',
        entrySource: 'shelf',
        group: 'kids',
        requestId: null,
        tapAt: 0,
        retries: shelfRetry,
        completed: false,
        sentFinal: false,
      }
      : null;
    if (shelfRecord) {
      shelfTelemetryRef.current = shelfRecord;
      if (!hadCachedBundleRef.current) {
        writePendingLoad({launchId: shelfRecord.launchId, game: '_shelf', entrySource: 'shelf', group: 'kids', startedAt: Date.now(), retries: shelfRetry});
      }
    }
    (async () => {
      try {
        if (guest) {
          const cat = await request('guest/catalog', 'GET', undefined, {retries: 1});
          if (!cancelled) {
            setBundle(cat);
            setNotice('');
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
          request('package', 'GET', undefined, {
            retries: 1,
            onMeta: ({requestId}) => { if (shelfRecord) shelfRecord.requestId = requestId; },
          }),
          request('profile').catch(() => null),
        ]);
        if (cancelled) return;
        setBundle(pkg);
        setNotice('');
        if (shelfRecord) {
          shelfRecord.completed = true;
          shelfRecord.readyMs = Math.max(0, performance.now());
          if (typeof pkg?.version === 'string' && /^[0-9a-f]{64}$/.test(pkg.version)) {
            shelfRecord.packageDigest = pkg.version;
          }
          if (!telemetryRef.current || telemetryRef.current.completed) writePendingLoad(null);
          visitMetaRef.current.shelfReported = true;
          sendLoadTelemetry(shelfRecord, 'ready', {cache: hadCachedBundleRef.current ? 'hit' : 'miss'});
        }
        const games = pkg.games || [];
        saveCachedBundle(games.filter(isKidsGame));
        void fridge.then((pokemon) => {
          if (!cancelled && pokemon) saveCachedBundle(games.filter((game) => isKidsGame(game) || game.id === POKEMON));
        });
        if (!editedRef.current && prof?.kids && typeof prof.kids === 'object') {
          const merged = {...DEFAULT_KIDS_SETTINGS, ...prof.kids};
          setKidsSettings(merged);
          saveLocalPrefs(merged);
        }
      } catch (err) {
        if (!cancelled) {
          if (shelfRecord && !shelfRecord.sentFinal) {
            shelfRecord.completed = true;
            shelfRecord.readyMs = Math.max(0, performance.now());
            if (err?.requestId) shelfRecord.requestId = err.requestId;
            sendLoadTelemetry(shelfRecord, 'shelf_error', {
              error: String(err?.message || 'shelf failed').slice(0, 160),
            });
          }
          setNotice((prev) => prev || err?.message || 'Could not load Cozy Kids shelf.');
        }
      }
    })();
    return () => { cancelled = true; };
  }, [session, guest, request, sendLoadTelemetry, shelfRetry]);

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

  const warmGame = useCallback((game) => {
    if (guest || !game?.id || game.kind !== 'web_bundle') return;
    const cacheKey = `${session?.user?.id || 'guest'}:${bundle?.version || ''}:${game.id}`;
    const existing = launchCacheRef.current.get(cacheKey);
    if (existing && (!existing.expires_at || existing.expires_at * 1000 - Date.now() > TICKET_BUFFER_MS)) return;
    if (warmingRef.current.has(cacheKey)) return;
    const pending = request('sessions', 'POST', {game: game.id}, {retries: 1})
      .then((next) => {
        if (next?.kind === 'web_bundle' && typeof next.launch_url === 'string') {
          launchCacheRef.current.set(cacheKey, next);
        }
        return next;
      })
      .finally(() => {
        warmingRef.current.delete(cacheKey);
      });
    pending.catch(() => {});
    warmingRef.current.set(cacheKey, pending);
  }, [bundle?.version, guest, request, session?.user?.id]);

  const playGame = useCallback(async (game, {fresh = false, immediateCover = false, retries = 0, entrySource = 'direct'} = {}) => {
    if (openingRef.current) return;
    openingRef.current = true;
    setOpeningId(game.id);
    if (immediateCover) setSlowId(game.id);
    setNotice('');
    const tapAt = performance.now();
    const group = game.id === POKEMON ? 'handheld' : 'kids';
    const record = {
      launchId: makeLaunchId(),
      game: game.id,
      entrySource,
      group,
      requestId: null,
      packageDigest: typeof bundle?.version === 'string' && /^[0-9a-f]{64}$/.test(bundle.version) ? bundle.version : null,
      tapAt,
      sessionMs: null,
      htmlMs: null,
      readyMs: null,
      firstFrameMs: null,
      retries,
      completed: false,
      sentFinal: false,
    };
    telemetryRef.current = record;
    writePendingLoad({
      launchId: record.launchId,
      game: record.game,
      entrySource,
      group,
      packageDigest: record.packageDigest,
      startedAt: Date.now(),
      retries,
    });
    try {
      const cacheKey = `${session?.user?.id || 'guest'}:${bundle?.version || ''}:${game.id}`;
      if (fresh) {
        launchCacheRef.current.delete(cacheKey);
        warmingRef.current.delete(cacheKey);
      }
      const cached = !guest && !fresh ? launchCacheRef.current.get(cacheKey) : null;
      const validCached = cached && cached.kind === 'web_bundle' && typeof cached.launch_url === 'string'
        && (!cached.expires_at || cached.expires_at * 1000 - Date.now() > TICKET_BUFFER_MS)
        ? cached
        : null;
      const warmed = !guest && !fresh && !validCached ? warmingRef.current.get(cacheKey) : null;
      const endpoint = guest ? 'guest/sessions' : 'sessions';
      const delayMs = immediateCover ? 0 : OPENING_MS;
      let limitTimer = null;
      const sessionStart = performance.now();
      const sessionPromise = validCached
        ? Promise.resolve(validCached)
        : Promise.race([
          warmed || request(endpoint, 'POST', {game: game.id}, {
            retries: 1,
            onMeta: ({requestId}) => { record.requestId = requestId; },
          }),
          new Promise((_, reject) => {
            limitTimer = setTimeout(() => {
              const err = new Error(`${game.title} is taking too long. Tap it to try again.`);
              err.code = 'timeout';
              reject(err);
            }, SESSION_LIMIT_MS);
          }),
        ]).finally(() => { if (limitTimer) clearTimeout(limitTimer); });
      const [next] = await Promise.all([
        sessionPromise.then((res) => {
          record.sessionMs = validCached ? 0 : Math.max(0, performance.now() - sessionStart);
          return res;
        }),
        delayMs > 0 ? new Promise((resolve) => { setTimeout(resolve, delayMs); }) : Promise.resolve(),
      ]);
      if (!guest && next?.kind === 'web_bundle' && typeof next.launch_url === 'string') {
        launchCacheRef.current.set(cacheKey, next);
      }
      attemptRef.current += 1;
      const attempt = attemptRef.current;
      quietKidsSound();
      if (next?.kind === 'web_bundle' && typeof next.launch_url === 'string') {
        const hash = next.profile_token ? `#profile=${encodeURIComponent(next.profile_token)}` : '';
        setLaunch({
          ...next,
          attempt,
          source: game,
          title: game.title,
          embed_url: game.id === POKEMON ? `${next.launch_url}?kids=1#${webBundleHash(next)}` : `${next.launch_url}${hash}`,
        });
      } else {
        setLaunch({...next, attempt, source: game, title: game.title});
      }
    } catch (err) {
      record.completed = true;
      writePendingLoad(null);
      record.sessionMs = Math.max(0, performance.now() - tapAt);
      const isTimeout = err?.code === 'timeout' || err?.name === 'AbortError';
      if (err?.requestId) record.requestId = err.requestId;
      sendLoadTelemetry(record, isTimeout ? 'session_timeout' : 'session_error', {
        error: String(err?.message || 'launch failed').slice(0, 160),
      });
      if (isTimeout) {
        setNotice(`${game.title} is taking too long. Tap it to try again.`);
      } else {
        setNotice(err?.message || 'Could not start this game right now.');
      }
    } finally {
      openingRef.current = false;
      setOpeningId(null);
      setSlowId(null);
    }
  }, [bundle?.version, guest, request, sendLoadTelemetry, session?.user?.id]);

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
    if (telemetryRef.current && !telemetryRef.current.completed && !telemetryRef.current.sentFinal) {
      telemetryRef.current.abandonedMs = Math.max(0, performance.now() - telemetryRef.current.tapAt);
      sendLoadTelemetry(telemetryRef.current, 'aborted');
    }
    writePendingLoad(null);
    setLaunch(null);
    setNotice('');
  }, [sendLoadTelemetry]);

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
  const retryLaunch = useCallback(() => {
    if (!launch || openingRef.current) return;
    const source = launch.source;
    const nextRetries = (telemetryRef.current?.retries || 0) + 1;
    exitGame();
    void playGame(source, {fresh: true, immediateCover: true, retries: nextRetries, entrySource: 'retry'});
  }, [exitGame, launch, playGame]);
  const retry = launch && (
    <button type="button" className="kids-pill" disabled={Boolean(openingId)} onClick={retryLaunch}>Try again</button>
  );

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
            onPlay={playGame}
            onWarm={warmGame}
            onOpenFridge={openFridgeItem}
          />
          <header className="kids-topbar">
            <div className="kids-brand">
              <img src="/arcade-kids-icon.svg" alt="" width="38" height="38" className="kids-brand-icon" />
              <h1 className="kids-title">Cozy Kids</h1>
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

          {message && (
            <div className="kids-notice" role="status">
              <span>{message}</span>
              {!bundle && notice && (
                <button
                  type="button"
                  className="kids-pill"
                  onClick={() => { setNotice(''); setShelfRetry((n) => n + 1); }}
                >
                  Try again
                </button>
              )}
            </div>
          )}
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
