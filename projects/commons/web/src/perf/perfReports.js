import {decodePhotoCode} from '@cozy/perf/photoCode.mjs';
import {newTraceId} from '@cozy/perf/trace.mjs';
import {isAutomated} from './automated.js';
import {scrub} from './forensics.js';
import {sender} from './perfClient.js';

const TICKET = 'cozy.perf.ticket.v1';
const LOADED = 'cozy.perf.loaded.v1';
const TICKET_WAIT_MS = 5_000;
const TRY_AGAIN_MS = 60_000;
const PLAY_ERROR_CLASSES = new Set(['js_error', 'game_error', 'gpu', 'network', 'bad_data']);
const SURFACES = new Set(['kids', 'arcade', 'commons', 'game']);
const TRACE_RE = /^[0-9a-f]{16}$/;
const GAME_RE = /^(?:_shelf|[a-z0-9][a-z0-9_-]{0,39})$/;
const BUILD_RE = /^[0-9a-f]{7,40}$/;
const MAX_PLAY_MS = 86_400_000;

const OUTCOMES = {
  ready: ['ready', 'ready'], painted: ['ready', 'ready'], loaded: ['ready', 'ready'], stuck: ['stuck', 'download'], unsure: ['slow', 'warm'],
  session_error: ['error', 'connect'], session_timeout: ['error', 'connect', 'timeout'], shelf_error: ['error', 'manifest'],
  aborted: ['loading', 'download'], reloaded: ['retry', 'download'], killed: ['error', 'play', 'unknown'],
};

const stageFacts = (stages) => Object.fromEntries(Object.entries(stages ?? {}).map(([name, ms]) => [name, Math.round(Math.min(300_000, Math.max(0, ms)))]));

function sanitizeLine(value, max) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const cleaned = scrub(value.replace(/\r?\n/g, ' '), max);
  return cleaned || undefined;
}

function sanitizeStack(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const cleaned = scrub(value, 700);
  return cleaned || undefined;
}

function sanitizeAsset(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  let text = value.replace(/\r?\n/g, ' ').trim();
  if (/^(?:blob|data):/i.test(text)) return scrub(text, 160) || undefined;
  text = text.replace(/^(?:[a-z][a-z0-9+.-]{0,20}:)?\/\/[^/?#\s]*/i, '');
  text = text.replace(/[?#].*$/, '');
  const cleaned = scrub(text, 160);
  return cleaned || undefined;
}

function sanitizeBreadcrumbs(values) {
  if (!Array.isArray(values)) return undefined;
  const crumbs = values
    .filter((item) => typeof item === 'string')
    .slice(-12)
    .map((item) => sanitizeLine(item, 120))
    .filter(Boolean);
  return crumbs.length ? crumbs : undefined;
}

function recall(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function keep(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* A private window can refuse this. */ }
}

function userOf(token) {
  try {
    return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub || null;
  } catch {
    return null;
  }
}

export function createReporter(to) {
  let auth = null;
  let quietUntil = 0;
  let judged = {};

  async function getTicket() {
    const {api, token} = auth || {};
    const user = token && userOf(token);
    if (!user) return undefined;
    const held = recall(TICKET);
    if (held?.user === user && held.expires_at * 1000 > Date.now() + TRY_AGAIN_MS) return held.ticket;
    if (Date.now() < quietUntil) return undefined;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), TICKET_WAIT_MS);
    try {
      const response = await fetch(`${api}/arcade/perf-ticket`, {method: 'POST', headers: {Authorization: 'Bearer ' + token}, signal: stop.signal});
      const {ticket, expires_at} = response.ok ? await response.json() : {};
      if (!ticket) throw new Error('No ticket');
      keep(TICKET, {user, ticket, expires_at});
      return ticket;
    } catch {
      // Sent without one: an event from nobody in particular still shows that the API is down.
      // Without a network nothing is sent at all, and what waits needs its ticket the moment the network is back.
      if (navigator.onLine !== false) quietUntil = Date.now() + TRY_AGAIN_MS;
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  // A package that this browser already loaded and now has to download again was thrown out of its cache.
  function cacheOf({cache, package: version, game, trace, outcome}) {
    if (!version || !game || game === '_shelf') return {cache};
    const name = `${version.slice(0, 12)}:${game}`;
    const loaded = [].concat(recall(LOADED) ?? []);
    if (judged.trace !== trace) judged = {trace, before: loaded.includes(name)};
    if (outcome === 'painted' && !loaded.includes(name)) keep(LOADED, [...loaded, name].slice(-40));
    return {cache: cache === 'miss' && judged.before ? 'evicted' : cache, prior_paint: judged.before};
  }

  to.useTickets(getTicket);
  return {
    /** Sends what an earlier visit could not. */
    flush({api, token}) {
      if (isAutomated()) return;
      auth = {api, token};
      to.flush();
    },
    loadReport({api, token, report, stages, forensics}) {
      if (!to.on || isAutomated()) return;
      auth = {api, token};
      const [status, stage, errorClass] = OUTCOMES[report.outcome] || [];
      if (!status) return;
      const code = report.photo_code ? decodePhotoCode(report.photo_code) : {};
      const trace = report.trace || newTraceId();
      const event = {
        trace, status, outcome: report.outcome, stage: code.stage || stage, error_class: code.errorClass || errorClass, photo_code: report.photo_code,
        surface: report.surface, game: report.game, request_id: report.request_id, ready_ms: report.ready_ms, first_frame_ms: report.first_frame_ms,
        session_ms: report.session_ms, html_ms: report.html_ms, probe: report.probe, api_probe_ms: report.api_probe_ms,
        game_probe_ms: report.game_probe_ms, game_status: report.game_status, cover: report.cover, browser: report.browser,
        nav_type: report.nav_type, retries: report.retries, page_age_s: report.page_age_s, play_ms: report.play_ms,
        build: report.build, ...(status !== 'ready' && forensics),
        ...stageFacts(stages), ...cacheOf({...report, trace}), transfer_bytes: report.transfer_bytes, request_count: report.request_count, cached_count: report.cached_count,
      };
      to.emit(Object.fromEntries(Object.entries(event).filter(([, value]) => value !== null && value !== undefined)));
    },
    playIncident({api, token, report, forensics} = {}) {
      if (!to.on || !report || isAutomated()) return;
      auth = {api, token};
      const event = {
        trace: typeof report.trace === 'string' && TRACE_RE.test(report.trace) ? report.trace : newTraceId(),
        stage: 'play',
        status: 'error',
        error_class: PLAY_ERROR_CLASSES.has(report.error_class) ? report.error_class : 'game_error',
        surface: SURFACES.has(report.surface) ? report.surface : 'kids',
        game: typeof report.game === 'string' && GAME_RE.test(report.game) ? report.game : undefined,
        play_ms: Number.isFinite(report.play_ms) ? Math.round(Math.min(MAX_PLAY_MS, Math.max(0, report.play_ms))) : undefined,
        error_detail: sanitizeLine(report.error_detail ?? forensics?.error_detail, 240),
        stack: sanitizeStack(report.stack ?? forensics?.stack),
        failed_asset: sanitizeAsset(report.failed_asset ?? forensics?.failed_asset),
        build: typeof report.build === 'string' && BUILD_RE.test(report.build) ? report.build : undefined,
        device: sanitizeLine(forensics?.device, 120),
        breadcrumbs: sanitizeBreadcrumbs(forensics?.breadcrumbs),
      };
      to.emit(Object.fromEntries(Object.entries(event).filter(([, value]) => value !== null && value !== undefined)));
    },
  };
}

export const reporter = createReporter(sender);
