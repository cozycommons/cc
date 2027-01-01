import { getUrl } from '../../api';
import {
  checkFlashHold,
  checkPublicFlashHold,
  checkSharedFlashHold,
  getCoachMatch,
  getCoachMatchReplay,
  getPublicCoachMatch,
  getPublicCoachReplay,
  getSharedCoachMatch,
  getSharedCoachReplay,
  improveFlashThrow,
  listPlaybooks,
  savePlaybook,
  simulateFlashThrow,
  simulatePublicFlashThrow,
  simulateSharedFlashThrow,
} from '../coachApi';
import { VALORANT_MAPS, normalizeMapKey } from '../coachMaps';

export const VALORANT_MINIMAPS = Object.fromEntries(
  Object.entries(VALORANT_MAPS).map(([k, v]) => [
    k,
    { name: v.name, xm: v.xm, ym: v.ym, xa: v.xa, ya: v.ya, image: v.minimap },
  ]),
);

const ASSET_CACHE_NAME = 'cozy-coach-assets-v1';
const REPLAY_CACHE_NAME = 'cozy-coach-replays-v1';
const LOCAL_NODE_STORAGE_KEY = 'tape-local-node-url';
const MAX_CACHED_REPLAYS = 8;

const LOCAL_SOURCE_ROUTE_RE =
  /^\/api\/(?:health|viewer-rounds(?:\/[A-Za-z0-9_-]+)?|(?:csgo-maps|cs2-maps|csgo-places)\/[A-Za-z0-9_-]+|csgo-radar\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?|csgo-models\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:glb|json))$/;

export function normalizeLocalNodeUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    if (!/^[a-zA-Z0-9._-]+(?::\d{1,5})?$/.test(parsed.host)) return '';
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

export function getSavedLocalNodeUrl() {
  try {
    return normalizeLocalNodeUrl(localStorage.getItem(LOCAL_NODE_STORAGE_KEY) || '');
  } catch {
    return '';
  }
}

export function saveLocalNodeUrl(raw) {
  const normalized = normalizeLocalNodeUrl(raw);
  try {
    if (normalized) localStorage.setItem(LOCAL_NODE_STORAGE_KEY, normalized);
    else localStorage.removeItem(LOCAL_NODE_STORAGE_KEY);
  } catch {
    // Ignore storage errors in private mode or test environments.
  }
  return normalized;
}

const bridgeState = {
  getToken: () => '',
  shareToken: null,
  sharedMatch: null,
  gameId: 'valorant',
  localNodeUrl: '',
  mapsByKey: new Map(),
  cloudMatchIds: new Set(),
  replayShaByMatch: new Map(),
  replayCache: new Map(),
  matchCache: new Map(),
  assetInflight: new Map(),
  cacheClearers: new Set(),
};

export function resolveBridgeAssetUrl(url) {
  const raw = String(url || '');
  if (!raw.startsWith('/api/')) return raw;
  const origin = bridgeState.localNodeUrl;
  if (!origin) return raw;
  const [pathname] = raw.split('?');
  if (!LOCAL_SOURCE_ROUTE_RE.test(pathname)) return raw;
  return `${origin}${pathname}`;
}

export async function fetchLocalNodeHealth(nodeUrl) {
  const origin = normalizeLocalNodeUrl(nodeUrl);
  if (!origin) throw new Error('Enter a valid http:// or https:// Tape node address (e.g. http://127.0.0.1:8765).');
  const res = await fetch(`${origin}/api/health`, { method: 'GET', mode: 'cors' });
  if (!res.ok) throw new Error(`Local Tape node responded HTTP ${res.status}`);
  return res.json();
}

export async function fetchLocalNodeRounds(nodeUrl) {
  const origin = normalizeLocalNodeUrl(nodeUrl);
  if (!origin) throw new Error('Enter a valid http:// or https:// Tape node address.');
  const res = await fetch(`${origin}/api/viewer-rounds`, { method: 'GET', mode: 'cors' });
  if (!res.ok) throw new Error(`Could not list local rounds (HTTP ${res.status})`);
  return res.json();
}

export function registerBridgeCacheClearer(fn) {
  if (typeof fn === 'function') bridgeState.cacheClearers.add(fn);
}

export function configureCoachBridge({
  getToken = () => '',
  shareToken = null,
  sharedMatch = null,
  gameId = 'valorant',
  localNodeUrl = null,
  maps = [],
  mapMeta = null,
  matches = [],
  preserveMatches = false,
  preserveLocalNode = false,
}) {
  const prevShare = bridgeState.shareToken;
  const prevNode = bridgeState.localNodeUrl;
  const prevGame = bridgeState.gameId;
  bridgeState.getToken = getToken;
  bridgeState.shareToken = shareToken || null;
  bridgeState.sharedMatch = sharedMatch || null;
  bridgeState.gameId = gameId;
  if (!preserveLocalNode) {
    bridgeState.localNodeUrl =
      localNodeUrl != null ? normalizeLocalNodeUrl(localNodeUrl) : getSavedLocalNodeUrl();
  }
  if (prevShare !== bridgeState.shareToken || prevNode !== bridgeState.localNodeUrl || prevGame !== bridgeState.gameId) {
    bridgeState.replayCache.clear();
    bridgeState.matchCache.clear();
    for (const fn of bridgeState.cacheClearers) fn(null);
  }
  if (!preserveMatches) {
    bridgeState.mapsByKey.clear();
    bridgeState.cloudMatchIds.clear();
  }
  for (const m of maps || []) {
    if (m?.map_id) bridgeState.mapsByKey.set(String(m.map_id).toLowerCase(), m);
    if (m?.display_name) bridgeState.mapsByKey.set(String(m.display_name).toLowerCase(), m);
  }
  if (mapMeta?.map_id) {
    bridgeState.mapsByKey.set(String(mapMeta.map_id).toLowerCase(), mapMeta);
    if (mapMeta.display_name) bridgeState.mapsByKey.set(String(mapMeta.display_name).toLowerCase(), mapMeta);
  }
  if (sharedMatch?.match_id) bridgeState.cloudMatchIds.add(String(sharedMatch.match_id));
  if (sharedMatch?.public_id) bridgeState.cloudMatchIds.add(String(sharedMatch.public_id));
  for (const match of matches || []) {
    if (match?.match_id) bridgeState.cloudMatchIds.add(String(match.match_id));
    if (match?.public_id) bridgeState.cloudMatchIds.add(String(match.public_id));
    if (match?.match_id && match?.replay_sha256) {
      bridgeState.replayShaByMatch.set(match.match_id, match.replay_sha256);
    }
  }
}

export function clearCoachBridgeCache(matchId = null) {
  if (matchId) {
    bridgeState.replayCache.delete(matchId);
    bridgeState.matchCache.delete(matchId);
    for (const fn of bridgeState.cacheClearers) fn(matchId);
    return;
  }
  bridgeState.replayCache.clear();
  bridgeState.matchCache.clear();
  bridgeState.cloudMatchIds.clear();
  bridgeState.replayShaByMatch.clear();
  for (const fn of bridgeState.cacheClearers) fn(null);
}

export async function clearUserReplayDiskCache() {
  clearCoachBridgeCache();
  try {
    if (typeof globalThis.caches?.delete === 'function') {
      await globalThis.caches.delete(REPLAY_CACHE_NAME);
    }
  } catch {
    // Ignore storage deletion failures in private mode or test environments.
  }
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function wrapDeg(angle) {
  return (((Number(angle) || 0) % 360) + 540) % 360 - 180;
}

function fmtClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function resolveMapMeta(name) {
  const key = decodeURIComponent(String(name || '')).trim().toLowerCase();
  return bridgeState.mapsByKey.get(key) || null;
}

const ALLOWED_MAP_PART_SUFFIXES = new Map([
  ['scene.json.gz', 'scene.json.gz'],
  ['scene0.bin.gz', 'scene0.bin.gz'],
  ['scene1.bin.gz', 'scene1.bin.gz'],
  ['tex.bin', 'tex.bin'],
  ['mesh', 'tri.gz'],
  ['json', 'json'],
]);

const SHARED_ASSET_ROOT_RE = /^\/coach\/shared\/[A-Za-z0-9._:%-]{16,240}\/assets\/v\/[0-9a-f]{64}$/;

function safeMapAssetUrl(meta, suffix) {
  const root = String(meta?.asset_root || '');
  const displayName = String(meta?.display_name || '');
  const isAuthedRoot = root.startsWith('/coach/assets/v/');
  const isPublicRoot = root.startsWith('/coach/public/assets/v/');
  const isSharedRoot = SHARED_ASSET_ROOT_RE.test(root);
  if ((!isAuthedRoot && !isPublicRoot && !isSharedRoot) || root.includes('..') || !displayName || displayName.includes('/')) {
    return null;
  }
  const variant = displayName === 'Bind' && suffix === 'json' ? '?viewer=1' : '';
  return `${getUrl()}${root}/${encodeURIComponent(`${displayName}.${suffix}`)}${variant}`;
}

function safeMapGlbUrl(meta) {
  const root = String(meta?.asset_root || '');
  const isAuthedRoot = root.startsWith('/coach/assets/v/');
  const isPublicRoot = root.startsWith('/coach/public/assets/v/');
  const isSharedRoot = SHARED_ASSET_ROOT_RE.test(root);
  if ((!isAuthedRoot && !isPublicRoot && !isSharedRoot) || root.includes('..')) {
    return null;
  }
  const rawFile =
    (typeof meta?.files?.scene_glb === 'string' && meta.files.scene_glb) ||
    (meta?.display_name ? `${meta.display_name}.glb` : '') ||
    (meta?.map_id ? `${meta.map_id}.glb` : '');
  const cleanFile = String(rawFile).trim();
  if (!cleanFile || cleanFile.includes('/') || cleanFile.includes('\\') || cleanFile.includes('..')) {
    return null;
  }
  return `${getUrl()}${root}/${encodeURIComponent(cleanFile)}`;
}

function assetNeedsAuth(meta) {
  const root = String(meta?.asset_root || '');
  return root.startsWith('/coach/assets/v/');
}

function mapAssetCacheKey(meta, assetUrl, suffix) {
  const parsed = new URL(assetUrl, window.location.href);
  const variant = parsed.search;
  if (meta?.version_sha256 && meta?.map_id && meta?.display_name) {
    const game = String(meta.game_id || bridgeState.gameId || 'valorant').toLowerCase();
    return `https://coach-assets.local/coach/assets/v/${encodeURIComponent(meta.version_sha256)}/${encodeURIComponent(game)}/${encodeURIComponent(meta.map_id)}/${encodeURIComponent(`${meta.display_name}.${suffix}`)}${variant}`;
  }
  return `https://coach-assets.local${parsed.pathname}${variant}`;
}

async function openCacheSafe(name) {
  try {
    if (typeof globalThis.caches?.open === 'function') {
      return await globalThis.caches.open(name);
    }
  } catch {
    // Cache API unavailable (private browsing / non-secure origin / test env).
  }
  return null;
}

async function fetchMapAssetCached(assetUrl, token, signal, cacheKeyOverride = null) {
  const cacheKey = cacheKeyOverride || `https://coach-assets.local${new URL(assetUrl).pathname}`;
  const cache = await openCacheSafe(ASSET_CACHE_NAME);
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch {
      // Ignore cache read failures and fall through to network.
    }
  }

  let pending = bridgeState.assetInflight.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const fetchInit = token ? { headers: { Authorization: `Bearer ${token}` } } : {};
      const res = await globalThis.fetch(assetUrl, fetchInit);
      if (!res.ok) return res;
      if (cache) {
        try {
          await cache.put(cacheKey, res.clone());
        } catch {
          // Ignore quota or storage errors.
        }
      }
      return res;
    })().finally(() => {
      bridgeState.assetInflight.delete(cacheKey);
    });
    bridgeState.assetInflight.set(cacheKey, pending);
  }

  const res = await pending;
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  return res.clone();
}

async function fetchReplayCached(token, matchId, gameId, shareToken = null) {
  if (shareToken) {
    return getSharedCoachReplay(shareToken);
  }
  const sha = bridgeState.replayShaByMatch.get(matchId);
  const cache = sha ? await openCacheSafe(REPLAY_CACHE_NAME) : null;
  const cacheKey = sha ? `https://coach-replays.local/${encodeURIComponent(gameId)}/${encodeURIComponent(matchId)}/${sha}` : null;

  if (cache && cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return await hit.json();
    } catch {
      // Fall through to network.
    }
  }

  let doc;
  if (token && !matchId.includes('~')) {
    try {
      doc = await getCoachMatchReplay(token, matchId, gameId);
    } catch {
      // Allow signed-in friends to open any public match URL seamlessly.
      doc = await getPublicCoachReplay(matchId, gameId);
    }
  } else {
    doc = await getPublicCoachReplay(matchId, gameId);
  }
  if (cache && cacheKey && doc && typeof doc === 'object') {
    try {
      await cache.put(cacheKey, jsonResponse(doc));
      const keys = await cache.keys();
      if (keys.length > MAX_CACHED_REPLAYS) {
        await Promise.all(keys.slice(0, keys.length - MAX_CACHED_REPLAYS).map((k) => cache.delete(k)));
      }
    } catch {
      // Ignore browser storage quota errors.
    }
  }
  return doc;
}

async function getReplayAndMatch(matchId) {
  const token = bridgeState.getToken();
  const shareToken = bridgeState.shareToken;
  const gameId = bridgeState.gameId;
  const cacheId = shareToken ? `shared:${shareToken}` : `${gameId}:${matchId}`;
  if (!bridgeState.replayCache.has(cacheId)) {
    bridgeState.replayCache.set(
      cacheId,
      fetchReplayCached(token, matchId, gameId, shareToken).catch((err) => {
        bridgeState.replayCache.delete(cacheId);
        throw err;
      }),
    );
  }
  if (!bridgeState.matchCache.has(cacheId)) {
    const matchPromise = shareToken
      ? (bridgeState.sharedMatch
          ? Promise.resolve(bridgeState.sharedMatch)
          : getSharedCoachMatch(shareToken).then((d) => d?.match || null))
      : token && !matchId.includes('~')
        ? getCoachMatch(token, matchId, gameId).catch(() =>
            getPublicCoachMatch(matchId, gameId).then((d) => d?.match || null),
          )
        : getPublicCoachMatch(matchId, gameId).then((d) => d?.match || null);
    bridgeState.matchCache.set(
      cacheId,
      matchPromise.catch(() => {
        bridgeState.matchCache.delete(cacheId);
        return null;
      }),
    );
  }
  const [doc, rec] = await Promise.all([
    bridgeState.replayCache.get(cacheId),
    bridgeState.matchCache.get(cacheId),
  ]);
  return { doc, rec };
}

/**
 * Parallel prefetch triggered on click/hover before the 3D canvas mounts, so replay JSON,
 * match record, and the first map geometry chunks stream simultaneously off disk or network.
 */
export function prefetchCoach3DSession({ token = '', gameId = 'valorant', maps = [], mapMeta = null, matchId = null, replaySha256 = null }) {
  configureCoachBridge({
    getToken: () => token,
    gameId,
    maps,
    mapMeta,
    matches: matchId ? [{ match_id: matchId, replay_sha256: replaySha256 || undefined }] : [],
    preserveMatches: true,
    preserveLocalNode: true,
  });
  if (matchId) {
    getReplayAndMatch(matchId).catch(() => {});
  }
  if (mapMeta) {
    const assetToken = assetNeedsAuth(mapMeta) ? token : '';
    if (gameId === 'cs2' || gameId === 'csgo') {
      const glbUrl = safeMapGlbUrl(mapMeta);
      if (glbUrl) fetchMapAssetCached(glbUrl, assetToken, undefined, mapAssetCacheKey(mapMeta, glbUrl, 'glb')).catch(() => {});
    } else {
      for (const suffix of ['json', 'scene.json.gz', 'scene0.bin.gz']) {
        const url = safeMapAssetUrl(mapMeta, suffix);
        if (url) fetchMapAssetCached(url, assetToken, undefined, mapAssetCacheKey(mapMeta, url, suffix)).catch(() => {});
      }
    }
  }
}

function pickFocusPuuid(doc, rec) {
  const fromSummary = rec?.study_summary_json?.focus_puuid;
  if (fromSummary && doc?.players?.[fromSummary]) return fromSummary;
  const players = doc?.players || {};
  const tracked = Object.keys(players).find((pid) => players[pid]?.tracked);
  return tracked || Object.keys(doc?.tracks || {})[0] || '';
}

function sampleTrackAt(rows, tMs) {
  if (!Array.isArray(rows) || !rows.length) return null;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] < tMs) lo = mid + 1;
    else hi = mid;
  }
  const cur = rows[lo];
  const prev = lo > 0 ? rows[lo - 1] : null;
  const best = prev && Math.abs(prev[0] - tMs) < Math.abs(cur[0] - tMs) ? prev : cur;
  return Math.abs(best[0] - tMs) <= 1000 ? best : null;
}

function sampleSlicedAt(rows, tSec) {
  if (!Array.isArray(rows) || !rows.length) return null;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] < tSec) lo = mid + 1;
    else hi = mid;
  }
  const cur = rows[lo];
  const prev = lo > 0 ? rows[lo - 1] : null;
  const best = prev && Math.abs(prev[0] - tSec) < Math.abs(cur[0] - tSec) ? prev : cur;
  return Math.abs(best[0] - tSec) <= 0.6 ? best : null;
}

function segmentNearSmoke(a, b, smokes, tSec) {
  for (const sm of smokes) {
    if (tSec < sm.t || tSec > sm.end) continue;
    const ax = a[1], ay = a[2], bx = b[1], by = b[2];
    const cx = sm.at[0], cy = sm.at[1];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const u = len2 > 1 ? Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / len2)) : 0;
    const px = ax + u * dx, py = ay + u * dy;
    if (Math.hypot(px - cx, py - cy) <= (sm.radius || 420)) return true;
  }
  return false;
}

function buildRoundSteps(tracks, kills) {
  const deathAt = new Map();
  for (const k of kills) {
    if (k.victim && (!deathAt.has(k.victim) || k.t < deathAt.get(k.victim))) {
      deathAt.set(k.victim, k.t);
    }
  }
  const steps = [];
  for (const [pid, rows] of Object.entries(tracks)) {
    const deadT = deathAt.get(pid) ?? Infinity;
    let lastEmit = -1;
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      if (r[0] >= deadT) break;
      const spd = r[7];
      if (spd == null || spd < 350) continue;
      if (r[0] - lastEmit < 0.34) continue;
      lastEmit = r[0];
      steps.push([r[0], pid, r[1], r[2], r[3]]);
    }
  }
  steps.sort((a, b) => a[0] - b[0]);
  return steps;
}

function buildRoundIntel({ focusPuuid, players, tracks, shots, kills, utility, rec, roundIdx, rel }) {
  const steps = buildRoundSteps(tracks, kills);
  if (!focusPuuid || !players[focusPuuid]) {
    return { sound_radius_m: 32.5, steps, falls: [], fights: [] };
  }
  const myTeam = players[focusPuuid].team;
  const smokes = utility.filter((u) => u.kind === 'smoke');
  const recFights = (rec?.fights || []).filter((f) => Number(f.round_num) === roundIdx);

  const fights = [];
  for (const k of kills) {
    if (k.killer !== focusPuuid && k.victim !== focusPuuid) continue;
    const t = k.t;
    if (k.cause === 'non_bullet') {
      fights.push({
        t,
        me: focusPuuid,
        enemy: null,
        enemy_agent: null,
        kind: 'death',
        weapon: k.weapon || 'Unknown',
        clues: [],
        enemy_saw: null,
        timing: {
          vulnerable: null,
          teammate_sync: null,
          summary: `Eliminated at ${fmtClock(t)} (no bullet kill recorded).`,
        },
      });
      continue;
    }
    if (!k.killer || k.killer === k.victim) {
      fights.push({
        t,
        me: focusPuuid,
        enemy: null,
        enemy_agent: null,
        kind: 'fall',
        weapon: null,
        clues: [],
        enemy_saw: null,
        timing: { vulnerable: null, teammate_sync: null, summary: `You fell off the map at ${fmtClock(t)}.` },
      });
      continue;
    }

    const kind = k.victim === focusPuuid ? 'death' : 'kill';
    const enemy = kind === 'death' ? k.killer : k.victim;
    const enemyAgent = players[enemy]?.agent || 'Enemy';
    const lookLo = Math.max(0, t - 6);
    const clues = [];

    // 1. Audible enemy footsteps within 32.5 m before the duel
    const myRows = tracks[focusPuuid] || [];
    const eRows = tracks[enemy] || [];
    let bestStepDist = Infinity;
    let firstStepT = null;
    let lastStepT = null;
    for (const r of eRows) {
      if (r[0] < lookLo) continue;
      if (r[0] > t - 0.15) break;
      if ((r[7] ?? 0) < 350) continue;
      const meAt = sampleSlicedAt(myRows, r[0]);
      if (!meAt) continue;
      const dM = Math.hypot(r[1] - meAt[1], r[2] - meAt[2]) / 100;
      if (dM <= 32.5) {
        if (firstStepT == null) firstStepT = r[0];
        lastStepT = r[0];
        if (dM < bestStepDist) bestStepDist = dM;
      }
    }
    if (firstStepT != null) {
      clues.push({
        t: firstStepT,
        t_end: lastStepT,
        kind: 'footsteps',
        m: Math.round(bestStepDist * 10) / 10,
        label: `${enemyAgent} footsteps (${Math.round(bestStepDist)} m)`,
        text: `${enemyAgent} ran within ${bestStepDist.toFixed(1)} m at ${fmtClock(firstStepT)} (audible footsteps).`,
      });
    }

    // 2. Enemy shots before the duel burst
    const enemyShots = shots.filter((s) => s[1] === enemy && s[0] >= lookLo && s[0] <= t - 0.7);
    if (enemyShots.length) {
      const st = enemyShots[enemyShots.length - 1][0];
      clues.push({
        t: st,
        kind: 'shot',
        label: `${enemyAgent} fired (${enemyShots.length} shots)`,
        text: `${enemyAgent} fired ${enemyShots.length} ${enemyShots.length === 1 ? 'shot' : 'shots'} by ${fmtClock(st)}.`,
      });
    }

    // 3. Stored server intel clues (smokes, etc.)
    const matchedRec = recFights.find((rf) => Math.abs(rel(rf.t_ms) - t) <= 0.6);
    for (const c of matchedRec?.metrics_json?.intel_clues || []) {
      const ct = rel(c.t_ms);
      if (clues.some((existing) => Math.abs(existing.t - ct) < 0.4 && existing.kind === c.kind)) continue;
      clues.push({
        t: ct,
        kind: c.kind === 'smoke' ? 'ability' : 'shot',
        label: c.kind === 'smoke' ? 'Smoke deployed' : 'Audio cue',
        text: c.text,
      });
    }

    // 4. Estimate contact time tightly so Fight Study clips jump straight into the duel:
    // anchor on the first shot exchanged between you and this enemy (within 2.5 s), else mutual facing within 2.0 s.
    let contactT = null;
    let smokedAtContact = false;
    const exchangeShot = shots.find(
      (s) => (s[1] === focusPuuid || s[1] === enemy) && s[0] >= Math.max(0, t - 2.5) && s[0] <= t,
    );
    const probeStart = exchangeShot
      ? Math.max(0, exchangeShot[0] - 0.45)
      : Math.max(0, t - 2.0);
    for (let probe = probeStart; probe <= t; probe += 0.1) {
      const meAt = sampleSlicedAt(myRows, probe);
      const enAt = sampleSlicedAt(eRows, probe);
      if (!meAt || !enAt) continue;
      const dx = enAt[1] - meAt[1];
      const dy = enAt[2] - meAt[2];
      const distM = Math.hypot(dx, dy) / 100;
      if (distM > 55) continue;
      const bearingToEnemy = (Math.atan2(dy, dx) * 180) / Math.PI;
      const bearingToMe = (Math.atan2(-dy, -dx) * 180) / Math.PI;
      const myErr = Math.abs(wrapDeg((meAt[4] || 0) - bearingToEnemy));
      const enErr = Math.abs(wrapDeg((enAt[4] || 0) - bearingToMe));
      if (myErr <= 32 && (exchangeShot || enErr <= 55)) {
        if (segmentNearSmoke(meAt, enAt, smokes, probe)) {
          smokedAtContact = true;
        } else {
          contactT = Math.round(probe * 100) / 100;
          break;
        }
      }
    }
    if (contactT == null && exchangeShot) {
      contactT = Math.round(Math.max(0, exchangeShot[0] - 0.3) * 100) / 100;
    }

    // 5. Closest living teammate for trade spacing
    const meAtFight = sampleSlicedAt(myRows, t);
    let nearestMateM = Infinity;
    if (meAtFight) {
      for (const [pid, info] of Object.entries(players)) {
        if (pid === focusPuuid || info.team !== myTeam) continue;
        const dead = kills.some((other) => other.victim === pid && other.t <= t);
        if (dead) continue;
        const mp = sampleSlicedAt(tracks[pid], t);
        if (!mp) continue;
        const dm = Math.hypot(mp[1] - meAtFight[1], mp[2] - meAtFight[2]) / 100;
        if (dm < nearestMateM) nearestMateM = dm;
      }
    }
    const mateSync = Number.isFinite(nearestMateM)
      ? {
          nearest_m: Math.round(nearestMateM * 10) / 10,
          better_t: null,
          text:
            nearestMateM <= 18
              ? `Closest teammate was ${nearestMateM.toFixed(1)} m away (in trade range).`
              : `Closest living teammate was ${nearestMateM.toFixed(1)} m away (outside trade range).`,
        }
      : null;

    fights.push({
      t,
      me: focusPuuid,
      enemy,
      enemy_agent: enemyAgent,
      kind,
      weapon: k.weapon || null,
      clues,
      enemy_saw: contactT != null ? { you_t: contactT, smoked: false } : smokedAtContact ? { you_t: null, smoked: true } : null,
      timing: {
        vulnerable: null,
        teammate_sync: mateSync,
        summary: mateSync ? mateSync.text : `${kind === 'kill' ? 'Eliminated' : 'Eliminated by'} ${enemyAgent} at ${fmtClock(t)}.`,
      },
    });
  }

  return { sound_radius_m: 32.5, steps, falls: [], fights };
}

function sliceWorldRound(matchId, doc, rec, roundIdx) {
  const rounds = Array.isArray(doc?.rounds) && doc.rounds.length ? doc.rounds : [{ start: 0, buy_end: 0 }];
  if (roundIdx < 0 || roundIdx >= rounds.length) {
    return { error: `Round ${roundIdx + 1} not found` };
  }
  const rawTracks = doc?.tracks || {};
  let maxTrackMs = 0;
  for (const rows of Object.values(rawTracks)) {
    if (Array.isArray(rows) && rows.length) {
      const lastT = Number(rows[rows.length - 1][0] || 0);
      if (lastT > maxTrackMs) maxTrackMs = lastT;
    }
  }
  const rInfo = rounds[roundIdx];
  const t0 = Number(rInfo.buy_end ?? rInfo.start ?? 0);
  const lo = t0 - 3000;
  const hi =
    roundIdx + 1 < rounds.length
      ? Number(rounds[roundIdx + 1].start ?? t0 + 150000)
      : maxTrackMs > t0
        ? Math.min(t0 + 150000, maxTrackMs)
        : t0 + 150000;
  const rel = (t) => Math.round((Number(t) - t0) / 10) / 100;

  const focusPuuid = pickFocusPuuid(doc, rec);
  const tracks = {};
  for (const [pid, rows] of Object.entries(rawTracks)) {
    if (!Array.isArray(rows)) continue;
    const sliced = [];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      if (r[0] < lo - 500) continue;
      if (r[0] > hi + 500) break;
      // Shared viewer reserves index 6 for crouch, VALORANT speed cm/s at index 7.
      sliced.push([rel(r[0]), r[1], r[2], r[3], r[4], r[5], 0, r.length > 6 ? r[6] : null]);
    }
    if (sliced.length) tracks[pid] = sliced;
  }

  const damage = Array.isArray(doc?.damage) ? doc.damage : [];
  const byShot = new Map();
  for (const hit of damage) {
    if (hit && hit.shot != null) {
      let list = byShot.get(hit.shot);
      if (!list) {
        list = [];
        byShot.set(hit.shot, list);
      }
      list.push(hit);
    }
  }

  const rawShots = Array.isArray(doc?.shots) ? doc.shots : [];
  const shots = [];
  for (let i = 0; i < rawShots.length; i += 1) {
    const s = rawShots[i];
    if (!s || s.t < lo || s.t > hi) continue;
    const hits = byShot.get(i) || [];
    // Skip non-bullet null-weapon trigger rows (e.g. yaw=0, pitch=0, z=track.z) unless they carry actual hit impacts.
    if (!s.weapon && !hits.length) continue;
    const row = [
      rel(s.t),
      s.puuid,
      Math.round(s.x || 0),
      Math.round(s.y || 0),
      Math.round(s.z || 0),
      s.yaw || 0,
      s.pitch || 0,
      s.view_yaw ?? null,
      s.view_pitch ?? null,
      damage.length ? (hits.length ? 1 : 0) : null,
      s.weapon || null,
      hits.some((h) => h.part === 'head'),
    ];
    if (hits.length) {
      row.push(
        hits.map((h) => ({
          at: [h.x, h.y, h.z],
          victim: h.victim,
          part: h.part,
          damage: h.damage,
          wall: Boolean(h.wall),
        })),
      );
    }
    shots.push(row);
  }

  // Infer per-sample crouch [0..1] in VALORANT tracks[pid][i][6]:
  // 1) Direct bullet-shot ground truth: standing shot.z - track.z ~= 76 cm; crouched ~= 58 cm (-18 cm extra eye drop).
  // 2) Smooth crouch dips: track.z drops 14..24 cm over <= 0.45 s while moving slowly (<= 280 cm/s) and later recovers.
  const shotsByPlayer = new Map();
  for (const sh of shots) {
    if (!sh[10]) continue;
    let list = shotsByPlayer.get(sh[1]);
    if (!list) {
      list = [];
      shotsByPlayer.set(sh[1], list);
    }
    list.push(sh);
  }
  for (const [pid, rows] of Object.entries(tracks)) {
    if (!rows.length) continue;
    // Pass 1: propagate direct crouched-shot observations onto contiguous same-Z track rows
    const pShots = shotsByPlayer.get(pid) || [];
    for (let si = 0; si < pShots.length; si += 1) {
      const sh = pShots[si];
      const st = sh[0];
      let loIdx = 0;
      let hiIdx = rows.length - 1;
      while (loIdx < hiIdx) {
        const mid = (loIdx + hiIdx) >> 1;
        if (rows[mid][0] < st) loIdx = mid + 1;
        else hiIdx = mid;
      }
      if (loIdx > 0 && Math.abs(rows[loIdx - 1][0] - st) < Math.abs(rows[loIdx][0] - st)) loIdx -= 1;
      const near = rows[loIdx];
      if (!near || Math.abs(near[0] - st) > 0.15) continue;
      const dz = sh[4] - near[3];
      if (dz >= 48 && dz <= 68) {
        const duckVal = Math.max(0, Math.min(1, Number(((75.5 - dz) / 17.5).toFixed(2))));
        const refZ = near[3];
        if (duckVal > near[6]) near[6] = duckVal;
        for (let j = loIdx - 1; j >= 0 && near[0] - rows[j][0] <= 2.5; j -= 1) {
          if (Math.abs(rows[j][3] - refZ) > 3.5) break;
          if (duckVal > rows[j][6]) rows[j][6] = duckVal;
        }
        for (let j = loIdx + 1; j < rows.length && rows[j][0] - near[0] <= 2.5; j += 1) {
          if (Math.abs(rows[j][3] - refZ) > 3.5) break;
          if (duckVal > rows[j][6]) rows[j][6] = duckVal;
        }
      }
    }
    // Pass 2: detect smooth -14..-24 cm crouch dips that hold & recover while moving slowly
    let i = 1;
    while (i < rows.length - 2) {
      const baseZ = rows[i - 1][3];
      const dropStart = rows[i][3] - baseZ;
      if (dropStart < -1.0 && dropStart > -12.0 && (rows[i][7] ?? 0) <= 285) {
        let minZ = rows[i][3];
        let minIdx = i;
        let k = i;
        while (k < rows.length && rows[k][0] - rows[i - 1][0] <= 0.45) {
          if (rows[k][3] < minZ) {
            minZ = rows[k][3];
            minIdx = k;
          }
          k += 1;
        }
        const totalDrop = baseZ - minZ;
        if (totalDrop >= 14 && totalDrop <= 24) {
          let endIdx = minIdx;
          let recovered = false;
          for (let m = minIdx + 1; m < rows.length && rows[m][0] - rows[minIdx][0] <= 12.0; m += 1) {
            const zNow = rows[m][3];
            if (Math.abs(zNow - minZ) <= 3.5 && (rows[m][7] ?? 0) <= 285) {
              endIdx = m;
            } else if (zNow - minZ >= 12 && Math.abs(zNow - baseZ) <= 6) {
              recovered = true;
              break;
            } else {
              break;
            }
          }
          if (recovered && endIdx >= minIdx) {
            for (let m = i; m <= endIdx; m += 1) {
              const d = Math.max(0, Math.min(1, Number(((baseZ - rows[m][3]) / 20).toFixed(2))));
              if (d > rows[m][6]) rows[m][6] = d;
            }
            i = endIdx + 1;
            continue;
          }
        }
      }
      i += 1;
    }
  }

  const flashes = [];
  for (const f of doc?.flashes || []) {
    if (!f || f.t < lo || f.t > hi) continue;
    flashes.push({
      t: rel(f.t),
      puuid: f.puuid,
      kind: f.kind,
      at: [Math.round(f.x || 0), Math.round(f.y || 0)],
      z: Math.round(f.z || 0),
      path: (f.path || []).map((pt) => [rel(pt[0]), pt[1], pt[2], pt[3]]),
      pop: f.pop ? [rel(f.pop[0]), f.pop[1], f.pop[2], f.pop[3]] : null,
      hits: (f.hits || [])
        .filter((h) => Number(h.seconds ?? 1) > 0)
        .map((h) => ({
          puuid: h.puuid,
          seconds: Number(h.seconds ?? 1.5),
          t: h.t != null ? rel(h.t) : null,
        })),
    });
  }

  const kills = [];
  for (const d of damage) {
    if (!d || !d.killed || d.t < lo || d.t > hi) continue;
    const killerSample = sampleTrackAt(rawTracks[d.puuid], d.t);
    const from = killerSample ? [Math.round(killerSample[1]), Math.round(killerSample[2])] : null;
    const at = [Math.round(d.x || 0), Math.round(d.y || 0)];
    const distM = from ? Math.round(Math.hypot(from[0] - at[0], from[1] - at[1]) / 100) : null;
    let weapon = d.weapon || null;
    if (!weapon && d.shot != null && rawShots[d.shot]) weapon = rawShots[d.shot].weapon || null;
    kills.push({
      t: rel(d.t),
      killer: d.puuid,
      victim: d.victim,
      weapon,
      weapon_id: d.weapon_id || null,
      ability_kill: Boolean(d.ability_kill),
      head: String(d.part || '').toLowerCase() === 'head',
      at,
      from,
      callout: '',
      distance_m: distM,
    });
  }
  kills.sort((a, b) => a.t - b.t);

  // Detect non-bullet eliminations (e.g. ability kills) strictly inside the round window [lo, hi - 150 ms]
  // so next-round spawn rows in [hi, hi + 500 ms] never hide deaths and final-round survivors never get fake deaths.
  // Fast downward drops (vz < -5.5 m/s) are left to replay-core.js's dedicated velocity/floor fall detector.
  const bulletVictims = new Set(kills.map((k) => k.victim));
  const roundEndSec = rel(hi);
  for (const [pid, rows] of Object.entries(tracks)) {
    if (bulletVictims.has(pid) || !rows.length) continue;
    const inRoundRows = rows.filter((r) => r[0] <= roundEndSec - 0.15);
    if (inRoundRows.length < 2) continue;
    const firstRow = inRoundRows[0];
    const lastRow = inRoundRows[inRoundRows.length - 1];
    if (firstRow[0] <= 2.5 && lastRow[0] > 1.0 && roundEndSec - lastRow[0] > 3.5) {
      let prevRow = inRoundRows[0];
      for (let j = inRoundRows.length - 2; j >= 0; j -= 1) {
        if (lastRow[0] - inRoundRows[j][0] >= 0.1) {
          prevRow = inRoundRows[j];
          break;
        }
      }
      const dtFall = lastRow[0] - prevRow[0];
      const vzMps = dtFall >= 0.08 ? (Number(lastRow[3] || 0) - Number(prevRow[3] || 0)) / (dtFall * 100) : 0;
      if (vzMps < -5.5) continue;
      kills.push({
        t: lastRow[0],
        killer: null,
        victim: pid,
        cause: 'non_bullet',
        weapon: 'Unknown',
        weapon_id: null,
        ability_kill: true,
        head: false,
        at: [Math.round(lastRow[1] || 0), Math.round(lastRow[2] || 0)],
        from: null,
        callout: '',
        distance_m: null,
      });
    }
  }
  kills.sort((a, b) => a.t - b.t);

  const utility = [];
  for (const u of doc?.utility || []) {
    if (!u) continue;
    const uEnd = u.end ?? u.t;
    if (uEnd < lo || u.t > hi) continue;
    const tRel = rel(u.t);
    const endRel = rel(uEnd);
    const ux = Math.round(u.x || 0);
    const uy = Math.round(u.y || 0);
    const uz = u.z != null ? Math.round(u.z) : 0;
    const radius = u.radius || 420;
    const baseItem = {
      t: tRel,
      end: endRel,
      kind: u.kind,
      agent: u.agent,
      at: [ux, uy],
      z: uz,
      radius,
      yaw: u.yaw,
    };
    // If a Sage/Vyse wall carries explicit segments, expand them; if a single Sage wall spans > 4 m,
    // split into 4 Barrier Orb ice blocks (260 cm spacing) so individual broken segments can disappear independently.
    if (u.kind === 'wall' && Array.isArray(u.segments) && u.segments.length) {
      for (const seg of u.segments) {
        if (!seg) continue;
        utility.push({
          ...baseItem,
          at: [Math.round(seg.x ?? seg.at?.[0] ?? ux), Math.round(seg.y ?? seg.at?.[1] ?? uy)],
          z: seg.z != null ? Math.round(seg.z) : uz,
          radius: seg.radius || 200,
          end: seg.end != null ? rel(seg.end) : endRel,
          broken_at: seg.broken_at != null ? rel(seg.broken_at) : null,
        });
      }
    } else if (u.kind === 'wall' && String(u.agent || '').toLowerCase() !== 'vyse' && radius >= 400) {
      const segSpacing = 260;
      const yawRad = ((Number(u.yaw || 0) + 90) * Math.PI) / 180;
      const dx = Math.cos(yawRad) * segSpacing;
      const dy = Math.sin(yawRad) * segSpacing;
      for (const offset of [-1.5, -0.5, 0.5, 1.5]) {
        utility.push({
          ...baseItem,
          at: [Math.round(ux + dx * offset), Math.round(uy + dy * offset)],
          radius: 200,
          broken_at: null,
        });
      }
    } else {
      let wallYaw = u.yaw;
      // Vyse Shear walls often omit yaw in parsed replays: infer perpendicular orientation from nearest Vyse/player aim.
      if (u.kind === 'wall' && wallYaw == null) {
        let bestDist = Infinity;
        let inferredYaw = null;
        for (const [pid, rows] of Object.entries(rawTracks)) {
          const isMatchAgent = doc?.players?.[pid]?.agent === u.agent;
          const samp = sampleTrackAt(rows, u.t);
          if (!samp) continue;
          const d = Math.hypot(samp[1] - ux, samp[2] - uy) - (isMatchAgent ? 1500 : 0);
          if (d < bestDist) {
            bestDist = d;
            inferredYaw = samp[4];
          }
        }
        if (inferredYaw != null) wallYaw = Number(inferredYaw.toFixed(1));
      }
      utility.push({ ...baseItem, yaw: wallYaw, broken_at: u.broken_at != null ? rel(u.broken_at) : null });
    }
  }

  // Infer broken Sage wall segments using an oriented bounding box check:
  // a living player must actually pass through the block interior (not hug the face or stand on top)
  // > 1.0 s after cast. Player track Z sits ~100 cm above floor Z (wall.z), and wall-top boosts are ~+400 cm.
  for (const u of utility) {
    if (u.kind !== 'wall' || u.broken_at != null) continue;
    const isVyse = String(u.agent || '').toLowerCase() === 'vyse';
    const hasYaw = u.yaw != null && Number.isFinite(Number(u.yaw));
    const yawRad = hasYaw ? (Number(u.yaw) * Math.PI) / 180 : 0;
    const nx = Math.cos(yawRad);
    const ny = Math.sin(yawRad);
    const halfNormal = isVyse ? 36 : 52;
    const halfSpan = isVyse ? Math.max(160, (u.radius || 320) * 0.7) : 118;
    let earliestPass = null;
    for (const rows of Object.values(tracks)) {
      if (!Array.isArray(rows) || !rows.length) continue;
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const rt = row[0];
        if (rt < u.t + 1.0 || rt > u.end) continue;
        const dz = (row[3] || 0) - (u.z || 0);
        if (dz < -40 || dz > 255) continue;
        const dx = row[1] - u.at[0];
        const dy = row[2] - u.at[1];
        const inside = hasYaw
          ? Math.abs(dx * nx + dy * ny) <= halfNormal && Math.abs(-dx * ny + dy * nx) <= halfSpan
          : Math.hypot(dx, dy) <= 72;
        if (inside) {
          if (earliestPass == null || rt < earliestPass) earliestPass = rt;
          break;
        }
      }
    }
    if (earliestPass != null) {
      u.broken_at = Number(Math.max(u.t + 0.6, earliestPass - 0.15).toFixed(2));
    }
  }

  const abilities = (doc?.abilities || [])
    .filter((a) => a && a.round === roundIdx && a.t >= lo && a.t <= hi)
    .map((a) => ({
      ...a,
      t: rel(a.t),
      end: a.end != null ? rel(a.end) : null,
    }));

  const players = {};
  for (const [pid, info] of Object.entries(doc?.players || {})) {
    players[pid] = { ...info, me: pid === focusPuuid };
  }

  const rawMapName = String(doc?.map || rec?.map_id || 'Bind');
  const mapKey = normalizeMapKey(rawMapName) || normalizeMapKey(rec?.map_id) || 'bind';
  const minimap = VALORANT_MINIMAPS[mapKey] || VALORANT_MINIMAPS[normalizeMapKey(rec?.map_id)] || VALORANT_MINIMAPS.bind;

  const intel = buildRoundIntel({
    focusPuuid,
    players,
    tracks,
    shots,
    kills,
    utility,
    rec,
    roundIdx,
    rel,
  });

  // Infer round winners ONLY when spike data is present with no plant in that round (pure elimination),
  // avoiding false winners on post-plant detonations/saves; resurrected players whose track resumes count as alive.
  const docSpikes = Array.isArray(doc?.spike) ? doc.spike : [];
  const hasSpikeTelemetry = docSpikes.length > 0;
  const roundSummaries = rounds.map((r, i) => {
    if (r?.winner) return { n: i, winner: r.winner };
    if (!hasSpikeTelemetry) return { n: i, winner: null };
    const rT0 = Number(r?.buy_end ?? r?.start ?? 0);
    const rHi =
      i + 1 < rounds.length
        ? Number(rounds[i + 1].start ?? rT0 + 150000)
        : maxTrackMs > rT0
          ? Math.min(rT0 + 150000, maxTrackMs)
          : rT0 + 150000;
    const plantedInRound = docSpikes.some(
      (sp) => sp && (sp.kind || 'plant') === 'plant' && sp.t >= rT0 - 2000 && sp.t <= rHi,
    );
    if (plantedInRound) return { n: i, winner: null };
    const probeMs = Math.max(rT0 + 1000, rHi - 1200);
    const aliveTeams = new Set();
    for (const [pid, info] of Object.entries(players)) {
      if (!info?.team) continue;
      const rows = rawTracks[pid];
      if (!Array.isArray(rows) || !rows.length) continue;
      const s = sampleTrackAt(rows, probeMs);
      if (s && Math.abs(s[0] - probeMs) <= 1500) {
        const latestKill = damage
          .filter((d) => d && d.killed && d.victim === pid && d.t >= rT0 - 2000 && d.t <= rHi)
          .reduce((best, d) => Math.max(best, Number(d.t || 0)), -1);
        // Track sample well after latest kill means player was revived (or Phoenix ult returned) and survived.
        const stillDead = latestKill >= 0 && Number(s[0]) <= latestKill + 800;
        if (!stillDead) aliveTeams.add(info.team);
      }
    }
    const inferred = aliveTeams.size === 1 ? [...aliveTeams][0] : null;
    return { n: i, winner: inferred };
  });

  const spike = docSpikes
    .filter((sp) => sp && sp.t >= lo && sp.t <= hi && (sp.x != null || Array.isArray(sp.at)))
    .map((sp) => {
      const sx = Array.isArray(sp.at) ? Number(sp.at[0] || 0) : Number(sp.x || 0);
      const sy = Array.isArray(sp.at) ? Number(sp.at[1] || 0) : Number(sp.y || 0);
      let zCm = sp.z != null ? Math.round(sp.z) : null;
      if (zCm == null && sp.player && rawTracks[sp.player]) {
        const sRow = sampleTrackAt(rawTracks[sp.player], sp.t);
        if (sRow && Number.isFinite(Number(sRow[3]))) zCm = Math.round(Number(sRow[3]) - 90);
      }
      if (zCm == null) {
        let bestD2 = Infinity;
        for (const rows of Object.values(rawTracks)) {
          const sRow = sampleTrackAt(rows, sp.t);
          if (!sRow || !Number.isFinite(Number(sRow[3]))) continue;
          const dx = Number(sRow[1] || 0) - sx;
          const dy = Number(sRow[2] || 0) - sy;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD2) {
            bestD2 = d2;
            zCm = Math.round(Number(sRow[3]) - 90);
          }
        }
      }
      return {
        kind: sp.kind || 'plant',
        t: rel(sp.t),
        site: sp.site || '',
        at: Array.isArray(sp.at) ? sp.at : [Math.round(sx), Math.round(sy)],
        z: zCm,
        player: sp.player || null,
      };
    });

  // Synthesize per-player state transitions (live HP from damage events + equipped weapon from shots/kills)
  // so VALORANT shares the exact same #gotv 5v5 broadcast roster bar and 1–0 POV hotkeys as CS:GO/CS2.
  const states = {};
  const roundDamage = damage
    .filter((d) => d && d.t >= lo && d.t <= hi && d.victim)
    .sort((a, b) => a.t - b.t);
  for (const pid of Object.keys(players)) {
    if (!tracks[pid]?.length) continue;
    const firstShotWeapon = shots.find((s) => s[1] === pid && s[10])?.[10]
      || kills.find((k) => k.killer === pid && k.weapon)?.weapon
      || '';
    const events = [];
    for (const s of shots) {
      if (s[1] === pid && s[10]) events.push({ t: s[0], kind: 'weapon', weapon: s[10] });
    }
    for (const d of roundDamage) {
      if (d.victim === pid) events.push({ t: rel(d.t), kind: 'dmg', dmg: Number(d.damage || 0), killed: Boolean(d.killed) });
    }
    for (const k of kills) {
      if (k.victim === pid) events.push({ t: k.t, kind: 'kill' });
    }
    // Detect Sage Resurrection / Phoenix Run It Back return: resumed movement > 0.8 s after a kill restores alive state (hp = -1: exact HP unknown).
    const pTrack = tracks[pid];
    for (const k of kills) {
      if (k.victim !== pid) continue;
      const deathSample = sampleTrackAt(pTrack, k.t + 0.5);
      const later = pTrack.find((pt) => {
        if (pt[0] <= k.t + 0.8) return false;
        if (!deathSample) return true;
        return Math.hypot(pt[1] - deathSample[1], pt[2] - deathSample[2]) > 35;
      });
      if (later) {
        events.push({ t: later[0], kind: 'revive' });
      }
    }
    events.sort((a, b) => a.t - b.t);
    let hp = 100;
    let curWeapon = firstShotWeapon;
    const rows = [[rel(lo), curWeapon, hp, 0, false, false, 0, '', false, false]];
    for (const ev of events) {
      let changed = false;
      if (ev.kind === 'weapon' && ev.weapon && ev.weapon !== curWeapon) {
        curWeapon = ev.weapon;
        changed = true;
      } else if (ev.kind === 'revive' && hp === 0) {
        // -1 signals alive with unknown HP until reliable damage/kill telemetry resumes.
        hp = -1;
        changed = true;
      } else if (ev.kind === 'dmg') {
        const baseHp = hp < 0 ? 100 : hp;
        const nextHp = ev.killed ? 0 : Math.max(1, baseHp - Math.max(0, Math.round(ev.dmg)));
        if (nextHp !== hp) {
          hp = nextHp;
          changed = true;
        }
      } else if (ev.kind === 'kill' && hp !== 0) {
        hp = 0;
        changed = true;
      }
      if (changed) {
        rows.push([ev.t, curWeapon, hp, 0, false, false, 0, '', false, false]);
      }
    }
    states[pid] = rows;
  }

  const focusTeam = players[focusPuuid]?.team || Object.values(players).find((p) => p?.team)?.team || 'Blue';
  const oppTeam = Object.values(players).find((p) => p?.team && p.team !== focusTeam)?.team || 'Red';
  let usBefore = 0;
  let themBefore = 0;
  let scoreKnownBefore = true;
  for (let i = 0; i < roundIdx; i += 1) {
    const w = roundSummaries[i]?.winner;
    if (w === focusTeam) usBefore += 1;
    else if (w === oppTeam) themBefore += 1;
    else scoreKnownBefore = false;
  }
  const curWinner = roundSummaries[roundIdx]?.winner ?? rInfo.winner ?? null;
  const scoreKnownAfter = scoreKnownBefore && (curWinner === focusTeam || curWinner === oppTeam);
  const usAfter = usBefore + (curWinner === focusTeam ? 1 : 0);
  const themAfter = themBefore + (curWinner === oppTeam ? 1 : 0);
  const roundInfo = {
    demoId: matchId,
    leftLabel: 'ALLY',
    rightLabel: 'ENEMY',
    scoreBefore: scoreKnownBefore ? [usBefore, themBefore] : null,
    scoreAfter: scoreKnownAfter ? [usAfter, themAfter] : null,
    winner: curWinner === focusTeam ? 'Allies' : curWinner === oppTeam ? 'Enemies' : curWinner,
    endTime: rel(hi),
  };

  return {
    match_id: matchId,
    map: minimap.name || rawMapName,
    round: roundIdx,
    rounds: roundSummaries,
    roundInfo,
    attackers: null,
    winner: curWinner,
    start: rel(lo),
    end: rel(hi),
    players,
    tracks,
    states,
    shots,
    flashes,
    utility,
    abilities,
    kills,
    spike,
    minimap: { image: minimap.image, xm: minimap.xm, ym: minimap.ym, xa: minimap.xa, ya: minimap.ya },
    intel,
  };
}

function buildMomentsPayload(matchId, doc, rec) {
  const focusPuuid = pickFocusPuuid(doc, rec);
  const rounds = doc?.rounds || [];
  const rawTracks = doc?.tracks || {};
  const players = doc?.players || {};
  const fights = rec?.fights || [];
  const mapName = String(doc?.map || rec?.map_id || 'Map');

  const moments = fights.map((f) => {
    const rIdx = Number(f.round_num ?? 0);
    const t0 = Number(rounds[rIdx]?.buy_end ?? rounds[rIdx]?.start ?? 0);
    const tMs = Number(f.t_ms || t0);
    const tRel = Math.round((tMs - t0) / 10) / 100;
    const isKill = Boolean(f.metrics_json?.is_kill);
    const oppId = f.metrics_json?.opponent_puuid || null;
    const oppAgent = f.metrics_json?.opponent_agent || f.metrics_json?.opponent_name || 'Enemy';
    const weapon = f.metrics_json?.weapon || 'rifle';
    const distM = f.metrics_json?.distance_m ?? null;

    const positions = {};
    for (const [pid, rows] of Object.entries(rawTracks)) {
      const sample = sampleTrackAt(rows, tMs);
      if (sample && sample.length >= 5) {
        positions[pid] = [Math.round(sample[1]), Math.round(sample[2]), Math.round(sample[3]), sample[4]];
      }
    }

    const focusTeam = players[focusPuuid]?.team;
    let nearestMate = null;
    let bestMateD = Infinity;
    const mePos = positions[focusPuuid];
    if (mePos && focusTeam) {
      for (const [pid, pos] of Object.entries(positions)) {
        if (pid === focusPuuid || players[pid]?.team !== focusTeam) continue;
        const dm = Math.hypot(pos[0] - mePos[0], pos[1] - mePos[1]) / 100;
        if (dm < bestMateD) {
          bestMateD = dm;
          nearestMate = pid;
        }
      }
    }

    const verb = isKill ? `Killed ${oppAgent}` : f.category === 'fall' ? 'Fell off the map' : `Died to ${oppAgent}`;
    const sentence = `Round ${rIdx + 1} (${fmtClock(tRel)}): ${verb}${weapon && f.category !== 'fall' ? ` with ${weapon}` : ''}${distM != null ? ` at ${distM} m` : ''}.`;

    return {
      match_id: matchId,
      map: mapName,
      round: rIdx,
      t: tRel,
      link_time: tRel,
      me: focusPuuid,
      killer: isKill ? focusPuuid : oppId,
      victim: isKill ? oppId : focusPuuid,
      mate: nearestMate,
      distance_m: distM,
      positions,
      source: `${mapName} · Fight Study`,
      sentence,
      category: f.category,
      label: `R${rIdx + 1} · ${verb}`,
      tags: f.reel_tags || [],
    };
  });
  return {
    title: `${mapName} · Key Moments`,
    moments,
    top: moments.length,
  };
}

function friendlyFlashKind(kindRaw, agent = '') {
  const k = String(kindRaw || '').toLowerCase();
  if (k.includes('kayo_flash')) return k.includes('underhand') ? 'KAY/O Right-click' : 'KAY/O Left-click';
  if (k.includes('phoenix_curveball')) return k.includes('left') ? 'Phoenix Curveball (Left)' : 'Phoenix Curveball (Right)';
  if (k.includes('skye')) return 'Skye Bird';
  return agent ? `${agent} flash` : kindRaw || 'Flash';
}

function formatAlternative(alt, throwT) {
  if (!alt || typeof alt !== 'object') return null;
  const pop = Array.isArray(alt.pop) && alt.pop.length >= 4
    ? [throwT + Number(alt.pop[0]), alt.pop[1], alt.pop[2], alt.pop[3]]
    : null;
  return {
    kind: alt.kind || 'overhand',
    yaw: alt.yaw_deg ?? alt.yaw ?? 0,
    pitch: alt.pitch_deg ?? alt.pitch ?? 0,
    summary: alt.summary || alt.verdict || '',
    enemies_blinded: alt.enemies_blinded || [],
    forgiving: Boolean(alt.forgiving),
    dodge_ms: alt.dodge_ms ?? null,
    pop,
    path: (alt.path || []).map((pt) => [throwT + Number(pt[0]), pt[1], pt[2], pt[3]]),
    bounces: (alt.bounces || []).map((pt) => [throwT + Number(pt[0]), pt[1], pt[2], pt[3]]),
  };
}

async function handleRoundFlashImprove(matchId, roundIdx, body) {
  const token = bridgeState.getToken();
  if (bridgeState.shareToken || !token) {
    return jsonResponse({
      alternative: null,
      note: bridgeState.shareToken
        ? 'Read-only shared replay — sign in to Tape to run new 3D throw searches.'
        : 'Sign in to Tape to run new 3D throw searches.',
    });
  }
  const { doc, rec } = await getReplayAndMatch(matchId);
  const mapKey = String(rec?.map_id || doc?.map || '').trim().toLowerCase();
  const gradeId = String(body?.grade_id || '').trim();
  const throwT = Number(body?.throw_t ?? 0);
  if (!mapKey || !gradeId) {
    return jsonResponse({ error: 'Missing map or flash grade id' }, 400);
  }
  const res = await improveFlashThrow(token, {
    game_id: bridgeState.gameId,
    map_id: mapKey,
    match_id: matchId,
    grade_id: gradeId,
  });
  bridgeState.matchCache.delete(matchId);
  const alt = formatAlternative(res?.alternative, throwT);
  if (!alt) {
    return jsonResponse({
      alternative: null,
      timed_out: Boolean(res?.timed_out),
      note: res?.note || res?.verdict || 'No 0-team-flash improvement found from this position.',
    });
  }
  return jsonResponse({ alternative: alt, cached: Boolean(res?.cached) });
}

async function handleRoundFlashesGet(matchId, roundIdx) {
  const { doc, rec } = await getReplayAndMatch(matchId);
  const world = sliceWorldRound(matchId, doc, rec, roundIdx);
  const rounds = doc?.rounds || [];
  const rInfo = rounds[roundIdx] || { start: 0, buy_end: 0 };
  const t0 = Number(rInfo.buy_end ?? rInfo.start ?? 0);
  const rel = (t) => Math.round((Number(t) - t0) / 10) / 100;
  const focusPuuid = pickFocusPuuid(doc, rec);
  const focusAgent = doc?.players?.[focusPuuid]?.agent || '';
  const mapName = String(world?.map || doc?.map || rec?.map_id || 'Bind');
  const grades = (rec?.utility_grades || []).filter((g) => Number(g.round_num) === roundIdx);
  const roundRawFlashes = (world?.flashes || []).filter((f) => f.puuid === focusPuuid);

  const flashes = grades.map((g, idx) => {
    const bt = g.better_throw_json || {};
    const alt = bt.alternative || null;
    const rawMatch = roundRawFlashes[idx] || null;
    const throwT = rel(bt.t_ms ?? t0);
    const rawPath = Array.isArray(bt.path) && bt.path.length
      ? bt.path.map((pt) => [rel(pt[0]), pt[1], pt[2], pt[3]])
      : rawMatch?.path || [];
    const rawPop = Array.isArray(bt.pop) && bt.pop.length >= 4
      ? [rel(bt.pop[0]), bt.pop[1], bt.pop[2], bt.pop[3]]
      : rawMatch?.pop || null;

    let actualPath = rawPath;
    let pathSource = rawPath.length >= 2 ? 'recorded' : 'missing';
    if (actualPath.length < 2 && rawPop && Array.isArray(bt.origin_cm) && bt.origin_cm.length >= 3) {
      actualPath = [
        [Math.max(0, throwT), bt.origin_cm[0], bt.origin_cm[1], bt.origin_cm[2]],
        rawPop,
      ];
      pathSource = 'estimated';
    }

    return {
      index: idx,
      grade_id: g.grade_id,
      t: Math.max(0, throwT),
      pop_t: rawPop ? Math.max(0, rawPop[0]) : Math.max(0, throwT + 1.2),
      kind: bt.kind_label || friendlyFlashKind(g.ability, focusAgent),
      is_kayo: String(g.ability || '').toLowerCase().includes('kayo'),
      grade: g.grade || 'C',
      score: bt.score ?? 50,
      reason: bt.verdict || '',
      path_source: pathSource,
      dodge_ms: bt.dodge_ms ?? null,
      dodge_label: bt.dodge_label || 'Dodge time unknown',
      enemies_blinded: bt.enemies_blinded ?? 0,
      allies_blinded: bt.allies_blinded ?? 0,
      actual_path: actualPath,
      actual_pop: rawPop,
      alternative: formatAlternative(alt, throwT),
    };
  });
  return jsonResponse({ match_id: matchId, round: roundIdx, map: mapName, flashes });
}

function releaseVelocity(rows, tSec) {
  const near = (at) => {
    const row = sampleSlicedAt(rows, at);
    return row && Math.abs(row[0] - at) <= 0.15 ? row : null;
  };
  const origin = near(tSec);
  const previous = near(tSec - 0.1);
  if (!origin || !previous || origin[0] <= previous[0]) return undefined;
  const velocity = [1, 2, 3].map((i) => (origin[i] - previous[i]) / 100 / (origin[0] - previous[0]));
  return velocity.every((v) => Number.isFinite(v) && Math.abs(v) <= 30) ? velocity : undefined;
}

function recordedAim(flash, origin) {
  const kind = /^kayo_flash_drive_(overhand|underhand)$/.exec(flash.kind)?.[1];
  return kind ? { kind, yaw_deg: origin[4] || 0, pitch_deg: origin[5] || 0 } : undefined;
}

async function handleRoundFlashesPost(matchId, roundIdx, body) {
  const { doc, rec } = await getReplayAndMatch(matchId);
  const world = sliceWorldRound(matchId, doc, rec, roundIdx);
  if (world.error) return jsonResponse(world, 404);
  const idx = Number(body?.index ?? 0);
  const flash = world.flashes[idx];
  if (!flash) return jsonResponse({ error: 'Recorded flash not found' }, 400);

  const casterTracks = world.tracks[flash.puuid] || [];
  const originRow = sampleSlicedAt(casterTracks, flash.t) || casterTracks[0];
  if (!originRow) return jsonResponse({ error: 'Missing thrower position' }, 422);

  const eyeCm = [originRow[1], originRow[2], originRow[3] + 76];
  const yawDeg = wrapDeg((originRow[4] || 0) + Number(body?.yaw || 0));
  const pitchDeg = Math.max(-89, Math.min(89, (originRow[5] || 0) + Number(body?.pitch || 0)));
  const kind = body?.kind === 'underhand' ? 'underhand' : 'overhand';

  // Gather living enemies, teammates, and active smokes at flash pop time (~t + fuse)
  const myTeam = world.players[flash.puuid]?.team || '';
  const evalT = flash.t + (kind === 'underhand' ? 1.0 : 1.6);
  const enemies = [];
  const mates = [];
  const missing = [];
  for (const [pid, info] of Object.entries(world.players || {})) {
    if (pid === flash.puuid || !info?.team) continue;
    const dead = world.kills.some((k) => k.victim === pid && k.t <= evalT);
    if (dead) continue;
    const row = sampleSlicedAt(world.tracks[pid], evalT);
    if (!row) {
      missing.push(pid);
      continue;
    }
    const actor = {
      id: pid,
      label: info.agent || 'Player',
      eye_cm: [row[1], row[2], row[3] + 76],
      yaw_deg: wrapDeg(row[4] || 0),
      pitch_deg: row[5] || 0,
    };
    if (info.team === myTeam) mates.push(actor);
    else enemies.push(actor);
  }
  const smokes = (world.utility || [])
    .filter((u) => u.kind === 'smoke' && u.t <= evalT && evalT <= u.end)
    .map((u) => ({ x: u.at[0], y: u.at[1], z: u.z || 0, radius: u.radius || 450 }));

  const recordedPath = (flash.path || [])
    .filter((pt) => Array.isArray(pt) && pt.length >= 4)
    .slice(0, 160)
    .map((pt) => [Math.max(0, Number(pt[0]) - flash.t), Number(pt[1]), Number(pt[2]), Number(pt[3])]);
  const recordedPop = Array.isArray(flash.pop) && flash.pop.length >= 4
    ? [Math.max(0, Number(flash.pop[0]) - flash.t), Number(flash.pop[1]), Number(flash.pop[2]), Number(flash.pop[3])]
    : null;

  const mapKey = normalizeMapKey(world.map || '');
  const simPayload = {
    game_id: bridgeState.gameId,
    map_id: mapKey,
    origin_cm: eyeCm,
    yaw_deg: yawDeg,
    pitch_deg: pitchDeg,
    kind,
    enemies,
    mates,
    smokes,
    recorded_aim: recordedAim(flash, originRow),
    thrower_velocity_m: releaseVelocity(casterTracks, flash.t),
    ...(recordedPath.length && recordedPop ? { recorded_path: recordedPath, recorded_pop: recordedPop } : {}),
  };
  const token = bridgeState.getToken();
  const sim = bridgeState.shareToken
    ? await simulateSharedFlashThrow(bridgeState.shareToken, simPayload)
    : token
      ? await simulateFlashThrow(token, simPayload)
      : await simulatePublicFlashThrow(simPayload);

  const pop = sim.pop ? [flash.t + sim.pop[0], sim.pop[1], sim.pop[2], sim.pop[3]] : null;
  const path = (sim.path || []).map((pt) => [flash.t + pt[0], pt[1], pt[2], pt[3]]);
  const bounces = (sim.bounces || []).map((pt) => [flash.t + pt[0], pt[1], pt[2], pt[3]]);

  const enemyVerdicts = Array.isArray(sim.verdicts) ? sim.verdicts : [];
  const mateVerdicts = Array.isArray(sim.mate_verdicts) ? sim.mate_verdicts : [];
  const recordedVerdicts = Array.isArray(sim.recorded_verdicts) ? sim.recorded_verdicts : [];
  const blindedEnemies = enemyVerdicts.filter((v) => v.blinded && v.id);
  const blindedMates = mateVerdicts.filter((v) => v.blinded && v.id);

  // Fight Study (fight-study.js:632-637) expects `exposed` to be an array of player ID strings
  // containing both blinded enemies and blinded teammates, and `missing` to be IDs lacking tracks.
  const exposed = [
    ...blindedEnemies.map((v) => v.id),
    ...blindedMates.map((v) => v.id),
  ];
  const hits = [
    ...blindedEnemies.map((v) => ({
      player: v.id,
      puuid: v.id,
      agent: v.label || 'Enemy',
      team: 'enemy',
      seconds: v.pop_flash ? 2.0 : 1.5,
      dodge_ms: v.dodge_ms,
    })),
    ...blindedMates.map((v) => ({
      player: v.id,
      puuid: v.id,
      agent: v.label || 'Teammate',
      team: 'ally',
      seconds: 1.5,
      dodge_ms: v.dodge_ms,
    })),
  ];

  let pov = null;
  const observerId = body?.observer ? String(body.observer) : '';
  if (observerId && pop) {
    const reaction = String(body?.reaction || 'recorded');
    const obsTracks = world.tracks[observerId] || [];
    const obsVerdict = enemyVerdicts.find((v) => v.id === observerId) || mateVerdicts.find((v) => v.id === observerId);
    const recVerdict = recordedVerdicts.find((v) => v.id === observerId);
    const warning = obsVerdict?.dodge_ms ?? null;
    const recordedWarning = recVerdict?.dodge_ms ?? null;
    const cue = warning != null ? Number((pop[0] - warning / 1000).toFixed(3)) : null;

    const winLo = Math.max(world.start ?? 0, flash.t - 0.5);
    const winHi = Math.min(world.end ?? pop[0] + 2.0, Math.max(pop[0], flash.pop?.[0] ?? pop[0]) + 1.6);
    const baseCamera = [];
    for (let t = winLo; t <= winHi + 0.001; t += 0.05) {
      const row = sampleSlicedAt(obsTracks, t);
      if (row) baseCamera.push([Number(t.toFixed(3)), row[1], row[2], row[3], row[4] || 0, row[5] || 0]);
    }

    let camera = baseCamera;
    let blind = obsVerdict ? Boolean(obsVerdict.blinded) : null;
    let angle = obsVerdict?.angle_deg ?? null;
    if (baseCamera.length && cue != null && reaction !== 'recorded') {
      const cueRow = sampleSlicedAt(obsTracks, cue) || baseCamera[0];
      const reactAt = cue + 0.2;
      if (reaction === 'hold') {
        camera = baseCamera.map((r) => (r[0] >= cue && r[0] <= pop[0] + 0.35 ? [r[0], r[1], r[2], r[3], cueRow[4] || 0, cueRow[5] || 0] : r));
      } else if (reaction === 'turn') {
        camera = baseCamera.map((r) => {
          if (r[0] < reactAt) return r;
          const u = Math.min(1, (r[0] - reactAt) / 0.18);
          return [r[0], r[1], r[2], r[3], wrapDeg((r[4] || 0) + 125 * u), r[5] || 0];
        });
        // If turning completes enough before pop (> 90 deg off pop), the flash is dodged.
        if (warning != null && warning >= 320) {
          blind = false;
          if (angle != null) angle = Number(Math.min(180, Math.abs(angle) + 115).toFixed(1));
        }
      } else if (reaction === 'retreat') {
        const dx = (cueRow[1] - originRow[1]) || 1;
        const dy = (cueRow[2] - originRow[2]) || 0;
        const len = Math.hypot(dx, dy) || 1;
        camera = baseCamera.map((r) => {
          if (r[0] < reactAt) return r;
          const u = Math.min(1, (r[0] - reactAt) / 0.35);
          return [r[0], r[1] + (dx / len) * 100 * u, r[2] + (dy / len) * 100 * u, r[3], r[4], r[5]];
        });
      }
    }

    // Reference median blind duration across matching throws in the match
    const refDurations = [];
    for (const f of doc?.flashes || []) {
      if (f?.puuid !== flash.puuid || f.kind !== 'kayo_flash_drive_' + kind || f.round === roundIdx) continue;
      for (const h of f.hits || []) {
        if (h?.puuid && world.players[h.puuid]?.team !== myTeam && Number(h.seconds) > 0) {
          refDurations.push(Number(h.seconds));
        }
      }
    }
    refDurations.sort((a, b) => a - b);
    const medianSec = refDurations.length
      ? refDurations[Math.floor(refDurations.length / 2)]
      : null;

    const obsAtRelease = sampleSlicedAt(obsTracks, flash.t) || obsTracks[0] || null;
    const sounds = [];
    if (obsAtRelease) {
      const distM = Math.hypot(originRow[1] - obsAtRelease[1], originRow[2] - obsAtRelease[2], originRow[3] - obsAtRelease[3]) / 100;
      sounds.push({ event: 'Release', at: Number(flash.t.toFixed(2)), distance: Number(distM.toFixed(1)) });
    }
    for (const b of bounces) {
      const obsAtBounce = sampleSlicedAt(obsTracks, b[0]) || obsAtRelease;
      if (obsAtBounce) {
        const distM = Math.hypot(b[1] - obsAtBounce[1], b[2] - obsAtBounce[2], b[3] - obsAtBounce[3]) / 100;
        sounds.push({ event: 'Bounce', at: Number(b[0].toFixed(2)), distance: Number(distM.toFixed(1)) });
      }
    }

    pov = {
      camera,
      cue,
      warning,
      recordedWarning,
      blind,
      angle,
      reference: { seconds: medianSec, n: refDurations.length },
      sounds,
    };
  }

  return jsonResponse({
    t: flash.t,
    pop,
    path,
    bounces,
    exposed,
    missing,
    hits,
    calibrated: sim.calibrated === true,
    verdicts: { enemies: enemyVerdicts, mates: mateVerdicts },
    ...(pov ? { pov } : {}),
  });
}

async function handleRoundCoveragePost(matchId, roundIdx, body) {
  const { doc, rec } = await getReplayAndMatch(matchId);
  const world = sliceWorldRound(matchId, doc, rec, roundIdx);
  if (world.error) return jsonResponse(world, 404);
  const idx = Number(body?.index ?? 0);
  const flash = world.flashes[idx];
  if (!flash || !Array.isArray(flash.pop) || flash.pop.length < 4) {
    return jsonResponse({ error: 'Recorded flash pop unavailable for coverage check.' }, 400);
  }

  const casterTracks = world.tracks[flash.puuid] || [];
  const originRow = sampleSlicedAt(casterTracks, flash.t) || casterTracks[0];
  if (!originRow) return jsonResponse({ error: 'Missing thrower position' }, 422);

  const myTeam = world.players[flash.puuid]?.team || '';
  const popT = flash.pop[0];
  const popPt = [flash.pop[1], flash.pop[2], flash.pop[3]];

  // Collect candidate holds: (1) living enemies this round near pop, (2) spatially deduplicated enemy holds from other rounds
  const holds = [];
  const addHold = (cand) => {
    if (holds.length >= 12) return;
    if (holds.some((h) => Math.hypot(h.pose[1] - cand.pose[1], h.pose[2] - cand.pose[2]) < 220)) return;
    holds.push(cand);
  };

  for (const [pid, info] of Object.entries(world.players || {})) {
    if (pid === flash.puuid || !info?.team || info.team === myTeam) continue;
    const dead = world.kills.some((k) => k.victim === pid && k.t <= popT);
    if (dead) continue;
    const row = sampleSlicedAt(world.tracks[pid], popT);
    if (!row) continue;
    const distM = Math.hypot(row[1] - popPt[0], row[2] - popPt[1]) / 100;
    if (distM > 32) continue;
    const hit = (flash.hits || []).find((h) => h.puuid === pid);
    addHold({
      id: `cur-${pid}`,
      pose: [popT, row[1], row[2], row[3], row[4] || 0, row[5] || 0],
      label: `${info.agent || 'Enemy'} · This round`,
      zone: info.agent || 'Enemy hold',
      source: 'This round',
      rounds: 1,
      gap: 0,
      hit: Boolean(hit),
      actual: hit ? `blinded ${Number(hit.seconds).toFixed(2)} s` : 'not blinded',
      clue: null,
    });
  }

  const rawRounds = doc?.rounds || [];
  for (let rIdx = 0; rIdx < rawRounds.length && holds.length < 12; rIdx += 1) {
    if (rIdx === roundIdx) continue;
    const rObj = rawRounds[rIdx];
    const rStart = rObj?.buy_end ?? rObj?.start ?? 0;
    const rEnd = rawRounds[rIdx + 1]?.start ?? rStart + 110000;
    for (const [pid, info] of Object.entries(doc?.players || {})) {
      if (!info?.team || info.team === myTeam) continue;
      const rows = doc?.tracks?.[pid] || [];
      for (let i = 0; i < rows.length; i += 8) {
        const row = rows[i];
        if (!row || row[0] < rStart || row[0] >= rEnd) continue;
        const distM = Math.hypot(row[1] - popPt[0], row[2] - popPt[1]) / 100;
        if (distM > 28) continue;
        const faceYaw = (Math.atan2(originRow[2] - row[2], originRow[1] - row[1]) * 180) / Math.PI;
        addHold({
          id: `r${rIdx}-${pid}-${i}`,
          pose: [popT, row[1], row[2], row[3], wrapDeg(faceYaw), 0],
          label: `Round ${rIdx + 1} · ${info.agent || 'Enemy'}`,
          zone: `Hold ${holds.length + 1}`,
          source: `Round ${rIdx + 1}`,
          rounds: 1,
          gap: null,
          hit: false,
          actual: null,
          clue: null,
        });
        if (holds.length >= 12) break;
      }
      if (holds.length >= 12) break;
    }
  }

  if (!holds.length) {
    return jsonResponse({ holds: [], flight: null, shot: null });
  }

  const hasTrial = body?.kind != null || body?.yaw != null || body?.pitch != null;
  const kind = body?.kind ?? (flash.kind?.endsWith('underhand') ? 'underhand' : 'overhand');
  const eyeCm = [originRow[1], originRow[2], originRow[3] + 76];
  const yawDeg = wrapDeg((originRow[4] || 0) + Number(body?.yaw || 0));
  const pitchDeg = Math.max(-89, Math.min(89, (originRow[5] || 0) + Number(body?.pitch || 0)));
  const smokes = (world.utility || [])
    .filter((u) => u.kind === 'smoke' && u.t <= popT && popT <= u.end)
    .map((u) => ({ x: u.at[0], y: u.at[1], z: u.z || 0, radius: u.radius || 450 }));
  const recordedPath = (flash.path || [])
    .filter((pt) => Array.isArray(pt) && pt.length >= 4)
    .slice(0, 160)
    .map((pt) => [Math.max(0, Number(pt[0]) - flash.t), Number(pt[1]), Number(pt[2]), Number(pt[3])]);
  const recordedPop = [Math.max(0, popT - flash.t), popPt[0], popPt[1], popPt[2]];

  const simPayload = {
    game_id: bridgeState.gameId,
    map_id: normalizeMapKey(world.map || ''),
    origin_cm: eyeCm,
    yaw_deg: yawDeg,
    pitch_deg: pitchDeg,
    kind,
    enemies: holds.map((h) => ({
      id: h.id,
      label: h.label,
      eye_cm: [h.pose[1], h.pose[2], h.pose[3] + 76],
      yaw_deg: wrapDeg(h.pose[4]),
      pitch_deg: h.pose[5],
    })),
    smokes,
    recorded_aim: recordedAim(flash, originRow),
    thrower_velocity_m: releaseVelocity(casterTracks, flash.t),
    recorded_path: recordedPath.length ? recordedPath : [[0, ...eyeCm], recordedPop],
    recorded_pop: recordedPop,
  };

  const token = bridgeState.getToken();
  const sim = bridgeState.shareToken
    ? await simulateSharedFlashThrow(bridgeState.shareToken, simPayload)
    : token
      ? await simulateFlashThrow(token, simPayload)
      : await simulatePublicFlashThrow(simPayload);

  const recById = new Map((sim.recorded_verdicts || []).map((v) => [v.id, v]));
  const trialById = new Map((sim.verdicts || []).map((v) => [v.id, v]));
  const outHolds = holds.map((h) => {
    const rv = recById.get(h.id);
    const tv = trialById.get(h.id);
    return {
      ...h,
      recorded: {
        warning: rv?.dodge_ms ?? null,
        reason: rv ? (rv.blinded ? null : (rv.reason || 'Blocked by wall')) : 'Unknown',
      },
      ...(hasTrial
        ? {
            trial: {
              warning: tv?.dodge_ms ?? null,
              reason: tv ? (tv.blinded ? null : (tv.reason || 'Blocked by wall')) : 'Unknown',
            },
          }
        : {}),
    };
  });

  const flight = hasTrial && sim.pop
    ? {
        pop: [flash.t + sim.pop[0], sim.pop[1], sim.pop[2], sim.pop[3]],
        path: (sim.path || []).map((pt) => [flash.t + pt[0], pt[1], pt[2], pt[3]]),
        bounces: (sim.bounces || []).map((pt) => [flash.t + pt[0], pt[1], pt[2], pt[3]]),
      }
    : null;
  const firstShot = (world.shots || []).find((s) => s[1] === flash.puuid && s[0] >= popT && s[0] <= popT + 3.0);
  const shot = firstShot ? Number((firstShot[0] - popT).toFixed(2)) : null;

  return jsonResponse({ holds: outHolds, flight, shot });
}

async function handleRoundHoldGet(matchId, roundIdx, urlObj) {
  const { doc, rec } = await getReplayAndMatch(matchId);
  const world = sliceWorldRound(matchId, doc, rec, roundIdx);
  if (world.error) return jsonResponse(world, 404);
  const observerId = urlObj.searchParams.get('observer') || '';
  const playerId = urlObj.searchParams.get('player') || '';
  const at = Number(urlObj.searchParams.get('at') ?? 0);
  const flashParam = urlObj.searchParams.get('flash');
  const obsRow = sampleSlicedAt(world.tracks[observerId], at);
  const plrRow = sampleSlicedAt(world.tracks[playerId], at);
  if (!obsRow || !plrRow) {
    return jsonResponse({ error: 'Missing track data for tucked cover check.' }, 422);
  }

  const samples = [];
  const winLo = Math.max(world.start ?? 0, at - 2.0);
  const winHi = Math.min(world.end ?? at + 2.0, at + 2.0);
  for (let t = winLo; t <= winHi + 0.001; t += 0.1) {
    const sr = sampleSlicedAt(world.tracks[playerId], t);
    if (sr) samples.push([Number(t.toFixed(2)), sr[1], sr[2], sr[3]]);
  }
  const smokes = (world.utility || [])
    .filter((u) => u.kind === 'smoke' && u.t <= at && at <= u.end)
    .map((u) => ({ x: u.at[0], y: u.at[1], z: u.z || 0, radius: u.radius || 450 }));

  const flash = flashParam != null && flashParam !== '' ? world.flashes[Number(flashParam)] : null;
  const flashPath = flash?.path?.length
    ? flash.path.slice(0, 160).map((pt) => [Math.max(0, Number(pt[0]) - flash.t), Number(pt[1]), Number(pt[2]), Number(pt[3])])
    : null;
  const flashPop = flash?.pop?.length >= 4
    ? [Math.max(0, Number(flash.pop[0]) - flash.t), Number(flash.pop[1]), Number(flash.pop[2]), Number(flash.pop[3])]
    : null;

  const payload = {
    game_id: bridgeState.gameId,
    map_id: normalizeMapKey(world.map || ''),
    observer_cm: [obsRow[1], obsRow[2], obsRow[3]],
    player_cm: [plrRow[1], plrRow[2], plrRow[3]],
    player_samples: samples,
    smokes,
    ...(flashPath && flashPop ? { flash_path: flashPath, flash_pop: flashPop } : {}),
  };
  const token = bridgeState.getToken();
  const res = bridgeState.shareToken
    ? await checkSharedFlashHold(bridgeState.shareToken, payload)
    : token
      ? await checkFlashHold(token, payload)
      : await checkPublicFlashHold(payload);

  return jsonResponse({
    pose: [at, res.pose_cm[0], res.pose_cm[1], res.pose_cm[2], res.yaw_deg, 0],
    distance: res.distance_m,
    views: res.views || [],
    direct: res.direct ?? null,
    warning: res.warning ?? null,
  });
}

async function handleMyFlashesGet(urlObj) {
  const matchId = urlObj.searchParams.get('match') || '';
  const roundIdx = Number(urlObj.searchParams.get('round') ?? 0);
  const releaseT = Number(urlObj.searchParams.get('release') ?? 0);
  if (!matchId) return jsonResponse({ choices: [] });
  const { doc, rec } = await getReplayAndMatch(matchId);
  const world = sliceWorldRound(matchId, doc, rec, roundIdx);
  if (world.error) return jsonResponse({ choices: [] });

  const grades = (rec?.utility_grades || []).filter((g) => Number(g.round_num) === roundIdx);
  const focus = pickFocusPuuid(doc, rec);
  const flash = world.flashes.find((f) => f.puuid === focus && Math.abs(f.t - releaseT) <= 0.01);
  const casterRow = flash && sampleSlicedAt(world.tracks[focus], flash.t);
  const roundMeta = doc?.rounds?.[roundIdx];
  const startMs = roundMeta ? (roundMeta.buy_end ?? roundMeta.start ?? 0) : 0;
  const matchedGrade = grades.find((g) => Math.abs(g.better_throw_json?.t_ms - startMs - releaseT * 1000) <= 10);
  if (!matchedGrade || !casterRow) {
    return jsonResponse({ choices: [], note: 'No matching grade for this release.' });
  }
  const improveRes = await handleRoundFlashImprove(matchId, roundIdx, {
    grade_id: matchedGrade?.grade_id || null,
    throw_t: flash?.t ?? releaseT,
  });
  const improved = await improveRes.json();
  const alt = improved?.alternative;
  if (!alt) return jsonResponse({ choices: [], note: improved.note || improved.error });
  const relYaw = Math.round(wrapDeg((alt.yaw ?? 0) - (casterRow[4] || 0)));
  const relPitch = Math.round(Math.max(-55, Math.min(55, (alt.pitch ?? 0) - (casterRow[5] || 0))));
  const observer = urlObj.searchParams.get('observer') || Object.keys(world.players).find(
    (id) => world.players[id].team !== world.players[focus].team && alt.enemies_blinded.includes(world.players[id].agent),
  );
  if (!observer || !world.players[observer] || world.players[observer].team === world.players[focus].team) {
    return jsonResponse({ choices: [], note: 'Choose an opponent to compare warning time.' });
  }
  const settings = {
    index: world.flashes.indexOf(flash), observer, kind: alt.kind,
    yaw: Math.max(-75, Math.min(75, relYaw)), pitch: relPitch,
  };
  const trial = await (await handleRoundFlashesPost(matchId, roundIdx, settings)).json();
  const check = trial.pov;
  const allyHit = trial.exposed?.some((pid) => world.players[pid]?.team === world.players[focus].team);
  if (allyHit || !check?.blind || check.warning == null || check.recordedWarning == null
      || check.recordedWarning - check.warning < 50) {
    return jsonResponse({ choices: [], note: 'No verified reduction in warning for this opponent without a predicted team flash.' });
  }
  return jsonResponse({
    choices: [{ ...settings, better: true, observer: world.players[observer].agent, warning: check.warning, summary: alt.summary }],
  });
}

async function handleFlashLabSimulate(body) {
  const mapKey = normalizeMapKey(body?.map || '');
  const hasXYZ = body?.x != null && body?.y != null && body?.z != null;
  const origin = hasXYZ
    ? [Number(body.x), Number(body.y), Number(body.z)]
    : body?.origin || body?.origin_cm || [0, 0, 160];
  const kind = body?.kind === 'underhand' ? 'underhand' : 'overhand';
  const simPayload = {
    game_id: bridgeState.gameId,
    map_id: mapKey,
    origin_cm: [Number(origin[0]), Number(origin[1]), Number(origin[2])],
    yaw_deg: wrapDeg(body?.yaw ?? body?.yaw_deg ?? 0),
    pitch_deg: Math.max(-89, Math.min(89, Number(body?.pitch ?? body?.pitch_deg ?? 0))),
    kind,
  };
  const token = bridgeState.getToken();
  const sim = bridgeState.shareToken
    ? await simulateSharedFlashThrow(bridgeState.shareToken, simPayload)
    : token
      ? await simulateFlashThrow(token, simPayload)
      : await simulatePublicFlashThrow(simPayload);
  return jsonResponse({
    ...sim,
    label: sim.label || (kind === 'underhand' ? 'KAY/O Right-click' : 'KAY/O Left-click'),
  });
}

function normalizeSavedThrow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const eye = Array.isArray(raw.eye) && raw.eye.length === 3
    ? raw.eye.map(Number)
    : Array.isArray(raw.origin_cm) && raw.origin_cm.length === 3
      ? raw.origin_cm.map(Number)
      : null;
  const name = String(raw.name || raw.label || '').trim();
  // Filter out corrupted [0,0,0] placeholder entries left by earlier delete bug
  if (!name || !eye || (eye[0] === 0 && eye[1] === 0 && eye[2] === 0 && !raw.name)) {
    return null;
  }
  const yaw = Number(raw.yaw ?? raw.yaw_deg ?? 0);
  const pitch = Number(raw.pitch ?? raw.pitch_deg ?? 0);
  return {
    id: String(raw.id || `fl-${Date.now()}`),
    name,
    label: name,
    kind: raw.kind === 'underhand' ? 'underhand' : 'overhand',
    eye,
    origin_cm: eye,
    yaw,
    pitch,
    yaw_deg: yaw,
    pitch_deg: pitch,
    verdict: String(raw.verdict || ''),
    saved_at: raw.saved_at || new Date().toISOString(),
  };
}

async function handleFlashLabSaved(method, urlObj, body) {
  const token = bridgeState.getToken();
  if (bridgeState.shareToken || !token) {
    if (method === 'GET') {
      const mapKey = String(urlObj.searchParams.get('map') || '').trim().toLowerCase();
      return jsonResponse({ map: mapKey, items: [], access: bridgeState.shareToken ? 'shared' : 'guest' });
    }
    return jsonResponse(
      { error: bridgeState.shareToken ? 'Read-only shared replay cannot save or delete throws.' : 'Sign in to save throws to your Playbook.' },
      403,
    );
  }
  const gameId = bridgeState.gameId;
  const mapKey = String(urlObj.searchParams.get('map') || body?.map || '').trim().toLowerCase();

  function collectMapThrows(playbooks, filterMap) {
    const ordered = (Array.isArray(playbooks) ? playbooks : [])
      .filter((p) => !filterMap || p.map_id === filterMap)
      .sort((a, b) => (a.side === 'attack' ? -1 : b.side === 'attack' ? 1 : 0));
    const seen = new Set();
    const items = [];
    for (const pb of ordered) {
      for (const raw of Array.isArray(pb.saved_throws_json) ? pb.saved_throws_json : []) {
        const norm = normalizeSavedThrow(raw);
        if (norm && !seen.has(norm.id)) {
          seen.add(norm.id);
          items.push({ ...norm, side: pb.side });
        }
      }
    }
    return items;
  }

  // Delete via POST { action: 'delete', id, map? } or HTTP DELETE (scans both Attack and Defense)
  const isDelete = method === 'DELETE' || (method === 'POST' && body?.action === 'delete');
  if (isDelete) {
    const id = String(body?.id || urlObj.searchParams.get('id') || '');
    if (!id) return jsonResponse({ error: 'Missing throw id' }, 400);
    const res = await listPlaybooks(token, gameId, mapKey || null);
    const playbooks = res.playbooks || [];
    const candidates = playbooks.filter((p) => !mapKey || p.map_id === mapKey);
    for (const pb of candidates) {
      const cleaned = (Array.isArray(pb.saved_throws_json) ? pb.saved_throws_json : [])
        .map(normalizeSavedThrow)
        .filter(Boolean);
      const next = cleaned.filter((item) => item.id !== id);
      if (next.length !== cleaned.length) {
        await savePlaybook(token, pb.map_id, pb.side || 'attack', {
          gameId,
          planJson: pb.plan_json || {},
          savedThrowsJson: next,
        });
        pb.saved_throws_json = next;
      }
    }
    return jsonResponse({ ok: true, items: collectMapThrows(playbooks, mapKey || null) });
  }

  if (!mapKey) return jsonResponse({ error: 'Missing map name' }, 400);
  const res = await listPlaybooks(token, gameId, mapKey);
  const playbooks = res.playbooks || [];
  const allSaved = collectMapThrows(playbooks, mapKey);

  if (method === 'GET') {
    return jsonResponse({ map: mapKey, items: allSaved });
  }
  if (method === 'POST') {
    const hasXYZ = body?.x != null && body?.y != null && body?.z != null;
    const eye = hasXYZ
      ? [Number(body.x), Number(body.y), Number(body.z)]
      : Array.isArray(body?.eye) && body.eye.length === 3
        ? body.eye.map(Number)
        : Array.isArray(body?.origin_cm) && body.origin_cm.length === 3
          ? body.origin_cm.map(Number)
          : null;
    const name = String(body?.name || body?.label || '').trim();
    if (!name || !eye) {
      return jsonResponse({ error: 'Saved throw requires name and camera coordinates' }, 400);
    }
    const targetSide = body?.side === 'defense' ? 'defense' : 'attack';
    const existing = playbooks.find((p) => p.map_id === mapKey && p.side === targetSide);
    const sideSaved = (Array.isArray(existing?.saved_throws_json) ? existing.saved_throws_json : [])
      .map(normalizeSavedThrow)
      .filter(Boolean);
    const yaw = wrapDeg(body?.yaw ?? body?.yaw_deg ?? 0);
    const pitch = Number(body?.pitch ?? body?.pitch_deg ?? 0);
    const entry = {
      id: body?.id || `fl-${Date.now()}`,
      name,
      label: name,
      kind: body?.kind === 'underhand' ? 'underhand' : 'overhand',
      eye,
      origin_cm: eye,
      yaw,
      pitch,
      yaw_deg: yaw,
      pitch_deg: pitch,
      verdict: String(body?.verdict || ''),
      saved_at: new Date().toISOString(),
    };
    const nextSide = [...sideSaved, entry].slice(-64);
    await savePlaybook(token, mapKey, targetSide, {
      gameId,
      planJson: existing?.plan_json || {},
      savedThrowsJson: nextSide,
    });
    if (existing) {
      existing.saved_throws_json = nextSide;
    } else {
      playbooks.push({ map_id: mapKey, side: targetSide, plan_json: {}, saved_throws_json: nextSide });
    }
    return jsonResponse({ ok: true, items: collectMapThrows(playbooks, mapKey) });
  }
  return jsonResponse({ error: 'Method not allowed' }, 405);
}

function inferTrackRange(tracks) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const rows of Object.values(tracks || {})) {
    if (!Array.isArray(rows) || !rows.length) continue;
    const t0 = Number(rows[0]?.[0]);
    const t1 = Number(rows[rows.length - 1]?.[0]);
    if (Number.isFinite(t0) && t0 < lo) lo = t0;
    if (Number.isFinite(t1) && t1 > hi) hi = t1;
  }
  return {
    start: Number.isFinite(lo) ? lo : 0,
    end: Number.isFinite(hi) ? hi : 0,
  };
}

function formatCloudSourceRound(baseId, doc, rec, roundIdx = null) {
  const mapName = String(doc?.map || doc?.map_id || rec?.map_id || '').trim();
  const bundledRounds = Array.isArray(doc?.rounds)
    ? doc.rounds.filter((r) => r && typeof r === 'object' && r.tracks && typeof r.tracks === 'object')
    : [];
  if (bundledRounds.length > 0) {
    const idx = Math.max(0, Math.min(bundledRounds.length - 1, Number(roundIdx ?? 0) || 0));
    const chosen = bundledRounds[idx];
    const roundNum = Number.isInteger(chosen.round) ? chosen.round : Number.isInteger(chosen.n) ? chosen.n : idx;
    const tracks = chosen.tracks || {};
    const inferred = inferTrackRange(tracks);
    const start = Number.isFinite(Number(chosen.start)) ? Number(chosen.start) : inferred.start;
    const end = Number.isFinite(Number(chosen.end)) ? Number(chosen.end) : Math.max(start, inferred.end);
    const roundsMeta = bundledRounds.map((r, i) => ({
      n: Number.isInteger(r.round) ? r.round : Number.isInteger(r.n) ? r.n : i,
      id: `${baseId}::r${i}`,
    }));
    return {
      ...chosen,
      id: idx === 0 ? baseId : `${baseId}::r${idx}`,
      game: chosen.game || doc.game || bridgeState.gameId,
      map: chosen.map || mapName,
      round: roundNum,
      start,
      end,
      players: chosen.players || doc.players || {},
      tracks,
      kills: chosen.kills || [],
      shots: chosen.shots || [],
      grenades: chosen.grenades || [],
      bomb: chosen.bomb || [],
      rounds: roundsMeta,
    };
  }
  const roundNum = Number.isInteger(doc?.round) ? doc.round : 0;
  const tracks = doc?.tracks || {};
  const inferred = inferTrackRange(tracks);
  const start = Number.isFinite(Number(doc?.start)) ? Number(doc.start) : inferred.start;
  const end = Number.isFinite(Number(doc?.end)) ? Number(doc.end) : Math.max(start, inferred.end);
  return {
    ...doc,
    id: baseId,
    game: doc?.game || bridgeState.gameId,
    map: mapName,
    round: roundNum,
    start,
    end,
    players: doc?.players || {},
    tracks,
    kills: doc?.kills || [],
    shots: doc?.shots || [],
    grenades: doc?.grenades || [],
    bomb: doc?.bomb || [],
    rounds: Array.isArray(doc?.rounds) && doc.rounds.length ? doc.rounds : [{ n: roundNum }],
  };
}

async function handleSourceViewerRound(rawId, path, init) {
  const decoded = decodeURIComponent(rawId);
  const splitMatch = decoded.match(/^(.+)::r(\d+)$/);
  const baseId = splitMatch ? splitMatch[1] : decoded;
  const roundIdx = splitMatch ? Number(splitMatch[2]) : null;
  const origin = bridgeState.localNodeUrl;
  const preferCloud =
    Boolean(bridgeState.shareToken) ||
    bridgeState.cloudMatchIds.has(baseId) ||
    baseId.includes('~') ||
    !origin;

  const tryCloud = async () => {
    const { doc, rec } = await getReplayAndMatch(baseId);
    if (!doc || typeof doc !== 'object') return null;
    return jsonResponse(formatCloudSourceRound(baseId, doc, rec, roundIdx));
  };

  if (preferCloud) {
    try {
      const res = await tryCloud();
      if (res) return res;
    } catch (err) {
      if (origin && !splitMatch && LOCAL_SOURCE_ROUTE_RE.test(path)) {
        try {
          return await fetch(`${origin}${path}`, { method: 'GET', mode: 'cors', signal: init?.signal });
        } catch {
          // Fall through to clean 404 below when local node is offline.
        }
      }
      return jsonResponse({ error: err?.message || 'Cloud replay unavailable.' }, 404);
    }
  }

  if (origin && LOCAL_SOURCE_ROUTE_RE.test(path)) {
    let localRes = null;
    try {
      localRes = await fetch(`${origin}${path}`, { method: 'GET', mode: 'cors', signal: init?.signal });
      if (localRes.ok) return localRes;
    } catch {
      localRes = null;
    }
    try {
      const cloudRes = await tryCloud();
      if (cloudRes) return cloudRes;
    } catch {
      // Return original local error response or 404 when cloud lookup also misses.
    }
    if (localRes) return localRes;
  }

  return jsonResponse({ error: 'Round not found.' }, 404);
}

/**
 * Drop-in fetch replacement for ported engine modules: intercepts `/api/...` routes
 * and serves them from Cozy Commons' authenticated `/coach/...` backend, private map store,
 * and local browser Cache API SSD cache.
 */
export async function coachFetch(input, init = {}) {
  const rawUrl = typeof input === 'string' ? input : input?.url || '';
  if (!rawUrl.startsWith('/api/')) {
    return jsonResponse({ error: 'Unsupported bridge route' }, 404);
  }

  const urlObj = new URL(rawUrl, 'https://coach.local');
  const path = urlObj.pathname;
  const method = String(init?.method || 'GET').toUpperCase();
  const token = bridgeState.getToken();

  // 0a. Source (CS2 / CS:GO) single or multi-round replay: cloud-first with Local/Tailnet fallback
  const sourceRoundMatch = method === 'GET' ? path.match(/^\/api\/viewer-rounds\/([^/]+)$/) : null;
  if (sourceRoundMatch) {
    return handleSourceViewerRound(sourceRoundMatch[1], path, init);
  }

  // 0b. Source (CS2 / CS:GO) 3D map geometry: cloud map package first, then Local/Tailnet node, else clean 404 (grid fallback)
  const sourceMapMatch = method === 'GET' ? path.match(/^\/api\/(?:cs2-maps|csgo-maps)\/([^/]+)$/) : null;
  if (sourceMapMatch) {
    const meta = resolveMapMeta(sourceMapMatch[1]);
    if (meta) {
      const glbUrl = safeMapGlbUrl(meta);
      if (glbUrl) {
        const assetToken = assetNeedsAuth(meta) && !bridgeState.shareToken ? token : '';
        return fetchMapAssetCached(glbUrl, assetToken, init?.signal, mapAssetCacheKey(meta, glbUrl, 'glb'));
      }
    }
    const origin = bridgeState.localNodeUrl;
    if (origin && LOCAL_SOURCE_ROUTE_RE.test(path)) {
      try {
        return await fetch(`${origin}${path}`, { method: 'GET', mode: 'cors', signal: init?.signal });
      } catch {
        return jsonResponse({ error: 'Local Tape node offline; using 3D grid.' }, 404);
      }
    }
    return jsonResponse({ error: 'Map geometry not installed locally; using 3D grid.' }, 404);
  }

  // 0c. Hybrid Local / Tailnet Node routes for CS:GO & CS2 listings, rigged GLBs, places, and radars
  if (method === 'GET' && LOCAL_SOURCE_ROUTE_RE.test(path)) {
    const origin = bridgeState.localNodeUrl;
    if (!origin) {
      if (path === '/api/viewer-rounds' || path === '/api/health') {
        return jsonResponse(
          { error: 'Connect a Local / Tailnet Tape node to list local CS:GO / CS2 rounds.' },
          503,
        );
      }
      return jsonResponse({ error: 'Optional local Source asset not available.' }, 404);
    }
    const target = `${origin}${path}`;
    try {
      return await fetch(target, { method: 'GET', mode: 'cors', signal: init?.signal });
    } catch {
      const status = path === '/api/viewer-rounds' || path === '/api/health' ? 503 : 404;
      return jsonResponse({ error: 'Local Tape node unreachable.' }, status);
    }
  }

  // 1. Map assets: /api/maps3d/:name and /api/maps3d/:name/:part (SSD-cached via Cache API)
  const mapPartMatch = path.match(/^\/api\/maps3d\/([^/]+)\/(.+)$/);
  if (mapPartMatch) {
    const meta = resolveMapMeta(mapPartMatch[1]);
    if (!meta) return jsonResponse({ error: `Map "${mapPartMatch[1]}" is not installed` }, 404);
    const suffix = ALLOWED_MAP_PART_SUFFIXES.get(mapPartMatch[2]);
    if (!suffix) return jsonResponse({ error: 'Unsupported map asset part' }, 404);
    const assetUrl = safeMapAssetUrl(meta, suffix);
    if (!assetUrl) return jsonResponse({ error: 'Invalid map asset path' }, 404);
    const assetToken = assetNeedsAuth(meta) && !bridgeState.shareToken ? token : '';
    return fetchMapAssetCached(assetUrl, assetToken, init?.signal, mapAssetCacheKey(meta, assetUrl, suffix));
  }

  const mapMetaMatch = path.match(/^\/api\/maps3d\/([^/]+)$/);
  if (mapMetaMatch) {
    const meta = resolveMapMeta(mapMetaMatch[1]);
    if (!meta) return jsonResponse({ error: `Map "${mapMetaMatch[1]}" is not installed` }, 404);
    const key = normalizeMapKey(meta.map_id || mapMetaMatch[1]);
    const mm = VALORANT_MINIMAPS[key] || VALORANT_MINIMAPS.bind;
    let mapJson = {};
    try {
      const jsonUrl = safeMapAssetUrl(meta, 'json');
      if (jsonUrl) {
        const assetToken = assetNeedsAuth(meta) && !bridgeState.shareToken ? token : '';
        const r = await fetchMapAssetCached(jsonUrl, assetToken, init?.signal, mapAssetCacheKey(meta, jsonUrl, 'json'));
        if (r.ok) mapJson = await r.json();
      }
    } catch {
      mapJson = {};
    }
    return jsonResponse({
      map: meta.display_name,
      mesh: mapJson,
      scene: mapJson.scene || null,
      cover: mapJson.cover || [],
      minimap: { image: mm.image, xm: mm.xm, ym: mm.ym, xa: mm.xa, ya: mm.ya },
      callouts: mapJson.callouts || [],
      floors: mapJson.floors || [],
    });
  }

  // 2a. Round flash improve: POST /api/replays/:id/rounds/:n/flashes/improve
  const roundFlashImproveMatch = path.match(/^\/api\/replays\/([^/]+)\/rounds\/(\d+)\/flashes\/improve$/);
  if (roundFlashImproveMatch && method === 'POST') {
    const matchId = decodeURIComponent(roundFlashImproveMatch[1]);
    const n = Number(roundFlashImproveMatch[2]);
    const body = init?.body ? JSON.parse(init.body) : {};
    return handleRoundFlashImprove(matchId, n, body);
  }

  // 2. Round flashes: GET / POST /api/replays/:id/rounds/:n/flashes
  const roundFlashesMatch = path.match(/^\/api\/replays\/([^/]+)\/rounds\/(\d+)\/flashes$/);
  if (roundFlashesMatch) {
    const matchId = decodeURIComponent(roundFlashesMatch[1]);
    const n = Number(roundFlashesMatch[2]);
    if (method === 'POST') {
      const body = init?.body ? JSON.parse(init.body) : {};
      return handleRoundFlashesPost(matchId, n, body);
    }
    return handleRoundFlashesGet(matchId, n);
  }

  // 2b. Round hold coverage: POST /api/replays/:id/rounds/:n/coverage
  const roundCoverageMatch = path.match(/^\/api\/replays\/([^/]+)\/rounds\/(\d+)\/coverage$/);
  if (roundCoverageMatch && method === 'POST') {
    const matchId = decodeURIComponent(roundCoverageMatch[1]);
    const n = Number(roundCoverageMatch[2]);
    const body = init?.body ? JSON.parse(init.body) : {};
    return handleRoundCoveragePost(matchId, n, body);
  }

  // 2c. Tucked cover hold check: GET /api/replays/:id/rounds/:n/hold
  const roundHoldMatch = path.match(/^\/api\/replays\/([^/]+)\/rounds\/(\d+)\/hold$/);
  if (roundHoldMatch && method === 'GET') {
    const matchId = decodeURIComponent(roundHoldMatch[1]);
    const n = Number(roundHoldMatch[2]);
    return handleRoundHoldGet(matchId, n, urlObj);
  }

  // 2d. Better throw lookup for What-if "Find less warning": GET /api/my-flashes
  if (path === '/api/my-flashes' && method === 'GET') {
    return handleMyFlashesGet(urlObj);
  }

  // 3. Round world slice: /api/replays/:id/rounds/:n
  const roundMatch = path.match(/^\/api\/replays\/([^/]+)\/rounds\/(\d+)$/);
  if (roundMatch) {
    const matchId = decodeURIComponent(roundMatch[1]);
    const n = Number(roundMatch[2]);
    const { doc, rec } = await getReplayAndMatch(matchId);
    const payload = sliceWorldRound(matchId, doc, rec, n);
    return jsonResponse(payload, payload.error ? 404 : 200);
  }

  // 4. Match moments: /api/replays/:id/moments
  const momentsMatch = path.match(/^\/api\/replays\/([^/]+)\/moments$/);
  if (momentsMatch) {
    const matchId = decodeURIComponent(momentsMatch[1]);
    const { doc, rec } = await getReplayAndMatch(matchId);
    return jsonResponse(buildMomentsPayload(matchId, doc, rec));
  }

  // 5. Flash Lab simulate & saved throws
  if (path === '/api/flash-lab/simulate' && method === 'POST') {
    const body = init?.body ? JSON.parse(init.body) : {};
    return handleFlashLabSimulate(body);
  }
  if (path === '/api/flash-lab/saved') {
    const body = init?.body ? JSON.parse(init.body) : {};
    return handleFlashLabSaved(method, urlObj, body);
  }

  // 6. Legacy local-only tour routes not used by Tape cloud view
  if (path === '/api/caught' || path === '/api/spray' || path === '/api/reel') {
    return jsonResponse({ error: 'Not available in cloud replay view yet.' }, 501);
  }
  if (path === '/api/replays') {
    return jsonResponse({ files: [] });
  }

  return jsonResponse({ error: `Unsupported bridge route: ${path}` }, 404);
}

export { improveFlashThrow };
