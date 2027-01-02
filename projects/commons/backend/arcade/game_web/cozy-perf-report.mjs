// Sends one small performance report per match to Cozy Commons, signed like a match result (cozy-match.mjs).
// A report never holds the game up: it is trimmed, sent once in the background, and a failure is dropped.
import { detectWebGlRenderer } from './cozy-quality.mjs';

const REPORTS = new URL('performance', import.meta.url).href;
const REPLY_MS = 15_000;
const MAX_BYTES = 15_000;
const MAX_KEEPALIVE_BYTES = 60_000;
const MOMENTS = 5;
const FRAMES_BEFORE = 2;
const FRAMES_AFTER = 1;
const MAX_ERRORS = 5;
const MAX_ERROR = 300;

// The slowest moments, each with only the frames next to the slow one.
export function trimMoments(moments, count = MOMENTS) {
  return moments.slice(0, count).map(({ frames, slowFrame, ...moment }) => {
    const from = Math.max(0, slowFrame - FRAMES_BEFORE);
    return { ...moment, slowFrame: slowFrame - from, frames: frames.slice(from, slowFrame + 1 + FRAMES_AFTER) };
  });
}

export function browserName(agent = navigator.userAgent) {
  const [, name, version] = /(Edg|OPR|Firefox)\/(\d+)/.exec(agent) || /(Chrome|CriOS|FxiOS)\/(\d+)/.exec(agent)
    || /(Version)\/(\d+).*Safari/.exec(agent) || [];
  const names = { Edg: 'Edge', OPR: 'Opera', CriOS: 'Chrome iOS', FxiOS: 'Firefox iOS', Version: 'Safari' };
  return name ? `${names[name] ?? name} ${version}` : undefined;
}

// Opens a drawing context the first time, so ask while the game loads. After that the answer is kept.
let card;
export function graphicsCard(detect = detectWebGlRenderer) {
  card ||= detect().replace(/[^A-Za-z0-9 ()[\],.:;/_+@#&-]/g, ' ').trim().slice(0, 160);
  return card || undefined;
}

// Agents and test browsers say that they are automated. How a game runs there says nothing about how it runs for players.
export const isAutomated = () => typeof navigator !== 'undefined' && navigator.webdriver === true;

export function createPerfReports({ game, token = '', url = REPORTS, request = (...args) => fetch(...args) }) {
  let id = crypto.randomUUID();
  let last = '';

  return {
    // The next report is about another match. Until then each replaces the one before.
    next() {
      id = crypto.randomUUID();
      last = '';
    },
    // Resolves to whether the server took it. Say why it was sent: the `match` ended, or the page was `closed` or hidden.
    async send({ moments = [], errors = [], ...facts }, ended = 'match') {
      if (!token || isAutomated()) return false;
      let kept = MOMENTS;
      let body;
      do {
        body = JSON.stringify({ game, ended, ...facts, moments: trimMoments(moments, kept), errors: errors.slice(-MAX_ERRORS).map((text) => String(text).slice(0, MAX_ERROR)) });
        kept -= 1;
      } while (body.length > MAX_BYTES && kept >= 0);
      if (body.length > MAX_BYTES || body === last) return false;
      last = body;
      const closing = ended === 'closed';
      const byteLength = typeof TextEncoder === 'function' ? new TextEncoder().encode(body).length : body.length;
      try {
        const reply = await request(`${url}/${id}`, {
          method: 'PUT',
          ...(byteLength <= MAX_KEEPALIVE_BYTES ? { keepalive: true } : {}),
          headers: { 'content-type': 'application/json', 'x-profile-token': token },
          body,
          ...(closing ? {} : { signal: AbortSignal.timeout(REPLY_MS) }),
        });
        return reply.ok;
      } catch {
        return false;
      }
    },
  };
}
