import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveRuntimeServiceUrl } from '../../runtimeConfig.js';

function getApiBase() {
  const apiUrl = resolveRuntimeServiceUrl(import.meta.env.VITE_API_URL);
  if (!apiUrl) throw new Error('VITE_API_URL is missing');
  return apiUrl;
}

function createViewSeed() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replaceAll('-', '');
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

const VIEW_SEED = createViewSeed();

export class DiceV2ApiError extends Error {
  constructor(status, message, detail = null) {
    super(message);
    this.name = 'DiceV2ApiError';
    this.status = status;
    this.detail = detail;
    this.code = typeof detail === 'object' && detail ? detail.code || null : null;
  }
}

function extractMessage(status, payload) {
  const detail = payload?.detail;
  if (typeof detail === 'string' && detail.trim()) return detail.trim();
  if (detail && typeof detail === 'object') {
    if (typeof detail.message === 'string' && detail.message.trim()) return detail.message.trim();
    if (typeof detail.code === 'string' && detail.code.trim()) return detail.code.replaceAll('_', ' ');
  }
  if (Array.isArray(detail) && detail[0]?.msg) return String(detail[0].msg);
  return `Request failed (${status})`;
}

async function request(path, { method = 'GET', token = null, body = undefined, headers = {}, signal = undefined } = {}) {
  const reqHeaders = {
    'X-Dice-View-Seed': VIEW_SEED,
    ...headers,
  };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) reqHeaders['Content-Type'] = 'application/json';

  const res = await fetch(`${getApiBase()}/dice${path}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: method === 'GET' ? 'no-store' : undefined,
    signal,
  });

  if (res.status === 204) return null;
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    throw new DiceV2ApiError(res.status, extractMessage(res.status, payload), payload?.detail ?? payload);
  }
  return payload;
}

// Scoped in-memory cache so mutations only clear affected slices and polling
// (e.g. Virtual Dice) never wipes unrelated pages.
const cacheStore = new Map();
const scopeVersions = new Map();
const listeners = new Set();

function scopeVersion(scope) {
  return scopeVersions.get(scope) || 0;
}

export function invalidateDiceV2(scopes = ['all']) {
  const list = Array.isArray(scopes) ? scopes : [scopes];
  if (list.includes('all')) {
    cacheStore.clear();
    for (const key of ['games', 'leaderboards', 'summary', 'duos', 'tournaments', 'live', 'profiles', 'virtual', 'photos']) {
      scopeVersions.set(key, scopeVersion(key) + 1);
    }
  } else {
    for (const scope of list) {
      scopeVersions.set(scope, scopeVersion(scope) + 1);
      for (const cacheKey of cacheStore.keys()) {
        if (cacheKey.startsWith(`${scope}:`)) cacheStore.delete(cacheKey);
      }
    }
  }
  listeners.forEach((fn) => fn());
}

export function resetDiceV2Cache() {
  cacheStore.clear();
  scopeVersions.clear();
  listeners.forEach((fn) => fn());
}

export function useDiceQuery(scope, key, fetcher, { enabled = true } = {}) {
  const fullKey = `${scope}:${key}`;
  const [tick, setTick] = useState(0);
  const [state, setState] = useState(() => {
    const cached = enabled ? cacheStore.get(fullKey) : undefined;
    return {
      data: cached !== undefined ? cached : null,
      loading: enabled && cached === undefined,
      error: null,
    };
  });
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  useEffect(() => {
    const onInvalidate = () => setTick((t) => t + 1);
    listeners.add(onInvalidate);
    return () => listeners.delete(onInvalidate);
  }, []);

  const reload = useCallback(() => {
    cacheStore.delete(fullKey);
    setTick((t) => t + 1);
  }, [fullKey]);

  useEffect(() => {
    if (!enabled) {
      setState({ data: null, loading: false, error: null });
      return undefined;
    }
    const controller = new AbortController();
    const versionAtStart = scopeVersion(scope);
    const cached = cacheStore.get(fullKey);
    setState((prev) => ({
      data: cached !== undefined ? cached : prev.data,
      loading: cached === undefined,
      error: null,
    }));

    Promise.resolve()
      .then(() => fetcherRef.current({ signal: controller.signal }))
      .then((result) => {
        if (controller.signal.aborted) return;
        if (scopeVersion(scope) === versionAtStart) {
          cacheStore.set(fullKey, result);
        }
        setState({ data: result, loading: false, error: null });
      })
      .catch((err) => {
        if (controller.signal.aborted || err?.name === 'AbortError') return;
        setState((prev) => ({
          data: prev.data,
          loading: false,
          error: err instanceof Error ? err : new Error(String(err || 'Request failed')),
        }));
      });

    return () => controller.abort();
  }, [enabled, fullKey, scope, tick]);

  return { ...state, reload };
}

export const diceV2Api = {
  // Profile & Settings
  getMe: (token, opts) => request('/me', { token, ...opts }),
  updateMe: async (token, body) => {
    const updated = await request('/me', { method: 'PUT', token, body });
    invalidateDiceV2(['profiles', 'leaderboards', 'summary', 'games']);
    return updated;
  },
  getProfile: (userId, token, opts) => request(`/profiles/${userId}`, { token, ...opts }),
  getProfileGames: (userId, limit = 50, token, opts) =>
    request(`/profiles/${userId}/games?limit=${limit}`, { token, ...opts }),
  getProfileRatingProgress: (userId, token, opts) =>
    request(`/profiles/${userId}/rating-progress`, { token, ...opts }),
  getBestPartner: (userId, token, opts) =>
    request(`/profiles/${userId}/best-partner`, { token, ...opts }),
  searchProfiles: (q = '', limit = 500, opts) =>
    request(`/profiles/search?q=${encodeURIComponent(q)}&limit=${limit}`, opts),

  // Leaderboards & Server-Derived Stats Summary
  getEloLeaderboard: (limit = 200, includeProvisional = true, token = null, opts = {}) =>
    request(`/leaderboard/elo?limit=${limit}&include_provisional=${includeProvisional}`, { token, ...opts }),
  getSinkLeaderboard: (limit = 100, token = null, opts = {}) =>
    request(`/leaderboard/sinks?limit=${limit}`, { token, ...opts }),
  getSelfSinkLeaderboard: (limit = 100, token = null, opts = {}) =>
    request(`/leaderboard/self-sinks?limit=${limit}`, { token, ...opts }),
  getStatsSummary: (token = null, opts = {}) =>
    request('/stats/summary', { token, ...opts }),
  getDuoLadder: (token, limit = 100, homepageEligible = false, opts = {}) =>
    request(`/stats/duos?limit=${limit}&homepage_eligible=${homepageEligible}`, { token, ...opts }),
  getDuoDetail: (token, duoId, opts = {}) =>
    request(`/stats/duos/${encodeURIComponent(duoId)}`, { token, ...opts }),

  // Games
  getGames: (limit = 25, offset = 0, token = null, opts = {}) =>
    request(`/games?limit=${limit}&offset=${offset}`, { token, ...opts }),
  getGame: (gameId, token = null, { reveal = false, duo = false, ...opts } = {}) => {
    const params = new URLSearchParams();
    if (reveal) params.set('reveal', '1');
    if (duo) params.set('duo', '1');
    const qs = params.toString();
    return request(`/games/${gameId}${qs ? `?${qs}` : ''}`, { token, ...opts });
  },
  createGame: async (token, body, idempotencyKey) => {
    const created = await request('/games', {
      method: 'POST',
      token,
      body,
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
    });
    invalidateDiceV2(['games', 'leaderboards', 'summary', 'duos', 'profiles', 'tournaments']);
    return created;
  },
  updateGame: async (token, gameId, body) => {
    const updated = await request(`/games/${gameId}`, { method: 'PUT', token, body });
    invalidateDiceV2(['games', 'leaderboards', 'summary', 'duos', 'profiles', 'tournaments']);
    return updated;
  },
  deleteGame: async (token, gameId, idempotencyKey) => {
    await request(`/games/${gameId}`, {
      method: 'DELETE',
      token,
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
    });
    invalidateDiceV2(['games', 'leaderboards', 'summary', 'duos', 'profiles', 'tournaments', 'live']);
  },
  getPhotos: (limit = 24, token = null, opts = {}) =>
    request(`/photos?limit=${limit}`, { token, ...opts }),
  getComments: (gameId, token = null, opts = {}) =>
    request(`/games/${gameId}/comments`, { token, ...opts }),
  createComment: async (token, gameId, body) => {
    const created = await request(`/games/${gameId}/comments`, { method: 'POST', token, body });
    invalidateDiceV2(['games', 'photos']);
    return created;
  },
  deleteComment: async (token, commentId) => {
    await request(`/comments/${commentId}`, { method: 'DELETE', token });
    invalidateDiceV2(['games', 'photos']);
  },

  // Live Referee
  getLiveGames: (token, opts = {}) => request('/live/games', { token, ...opts }),
  getLiveGame: (token, matchId, opts = {}) => request(`/live/games/${matchId}`, { token, ...opts }),
  getLivePulse: (token, matchId, opts = {}) => request(`/live/games/${matchId}/pulse`, { token, ...opts }),
  createLiveGame: async (token, body, idempotencyKey) => {
    const created = await request('/live/games', {
      method: 'POST',
      token,
      body,
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
    });
    invalidateDiceV2(['live']);
    return created;
  },
  joinLiveGame: async (token, matchId) => {
    const res = await request(`/live/games/${matchId}/referees/me`, { method: 'PUT', token });
    invalidateDiceV2(['live']);
    return res;
  },
  leaveLiveGame: async (token, matchId) => {
    const res = await request(`/live/games/${matchId}/referees/me`, { method: 'DELETE', token });
    invalidateDiceV2(['live']);
    return res;
  },
  sendLiveCommand: async (token, matchId, command) => {
    const receipt = await request(`/live/games/${matchId}/commands`, {
      method: 'POST',
      token,
      body: command,
    });
    invalidateDiceV2(['live', 'games', 'leaderboards', 'summary', 'duos']);
    return receipt;
  },
  updateLiveSettings: async (token, matchId, body) => {
    const updated = await request(`/live/games/${matchId}/settings`, {
      method: 'PUT',
      token,
      body,
    });
    invalidateDiceV2(['live', 'games', 'leaderboards', 'summary', 'duos']);
    return updated;
  },

  // Tournaments & Virtual Dice
  getTournaments: (token = null, opts = {}) => request('/tournaments', { token, ...opts }),
  getTournament: (tournamentId, token = null, opts = {}) =>
    request(`/tournaments/${tournamentId}`, { token, ...opts }),
  enrollInTournament: async (token, tournamentId, userId = null) => {
    const res = await request(`/tournaments/${tournamentId}/enroll`, {
      method: 'POST',
      token,
      body: userId ? { user_id: userId } : {},
    });
    invalidateDiceV2(['tournaments']);
    return res;
  },
  unenrollFromTournament: async (token, tournamentId, userId) => {
    const res = await request(`/tournaments/${tournamentId}/enroll/${userId}`, {
      method: 'DELETE',
      token,
    });
    invalidateDiceV2(['tournaments']);
    return res;
  },
  openVirtualBankroll: (token, tournamentId) =>
    request(`/virtual/tournaments/${tournamentId}/bankroll`, { method: 'POST', token }),
  getVirtualLeaderboard: (token, tournamentId, opts = {}) =>
    request(`/virtual/tournaments/${tournamentId}/leaderboard`, { token, ...opts }),
  getVirtualMarkets: (token, tournamentId, opts = {}) =>
    request(`/virtual/tournaments/${tournamentId}/markets`, { token, ...opts }),
  getVirtualPicks: (token, tournamentId, opts = {}) =>
    request(`/virtual/tournaments/${tournamentId}/picks`, { token, ...opts }),
  placeVirtualPick: async (token, tournamentId, marketId, body) => {
    const res = await request(`/virtual/tournaments/${tournamentId}/markets/${marketId}/picks`, {
      method: 'POST',
      token,
      body,
    });
    invalidateDiceV2(['virtual']);
    return res;
  },
};
