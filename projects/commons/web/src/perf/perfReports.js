import {decodePhotoCode} from '@cozy/perf/photoCode.mjs';
import {newTraceId} from '@cozy/perf/trace.mjs';
import {sender} from './perfClient.js';

const TICKET = 'cozy.perf.ticket.v1';
const LOADED = 'cozy.perf.loaded.v1';
const TICKET_WAIT_MS = 5_000;
const TRY_AGAIN_MS = 60_000;

const OUTCOMES = {
  ready: ['ready', 'ready'], painted: ['ready', 'ready'], loaded: ['ready', 'ready'], stuck: ['stuck', 'download'], unsure: ['slow', 'warm'],
  session_error: ['error', 'connect'], session_timeout: ['error', 'connect', 'timeout'], shelf_error: ['error', 'manifest'],
  aborted: ['loading', 'download'], reloaded: ['retry', 'download'], killed: ['error', 'play', 'unknown'],
};

const stageFacts = (stages) => Object.fromEntries(Object.entries(stages ?? {}).map(([name, ms]) => [name, Math.round(Math.min(300_000, Math.max(0, ms)))]));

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
      auth = {api, token};
      to.flush();
    },
    loadReport({api, token, report, stages, forensics}) {
      if (!to.on) return;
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
  };
}

export const reporter = createReporter(sender);
