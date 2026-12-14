import { getUrl } from '../../api';
import {
  getCoachMatch,
  getCoachMatchReplay,
  improveFlashThrow,
  listPlaybooks,
  savePlaybook,
  simulateFlashThrow,
} from '../coachApi';

// Public VALORANT minimap coordinate transforms (zero bundled textures; images stream from public CDN).
export const VALORANT_MINIMAPS = {
  abyss: { name: 'Abyss', xm: 8.1e-5, ym: -8.1e-5, xa: 0.5, ya: 0.5, image: 'https://media.valorant-api.com/maps/224b0a95-48b9-f703-1bd8-67aca101a61f/displayicon.png' },
  ascent: { name: 'Ascent', xm: 7e-5, ym: -7e-5, xa: 0.813895, ya: 0.573242, image: 'https://media.valorant-api.com/maps/7eaecc1b-4337-bbf6-6ab9-04b8f06b3319/displayicon.png' },
  bind: { name: 'Bind', xm: 5.9e-5, ym: -5.9e-5, xa: 0.576941, ya: 0.967566, image: 'https://media.valorant-api.com/maps/2c9d57ec-4431-9c5e-2939-8f9ef6dd5cba/displayicon.png' },
  breeze: { name: 'Breeze', xm: 7e-5, ym: -7e-5, xa: 0.465123, ya: 0.833078, image: 'https://media.valorant-api.com/maps/2fb9a4fd-47b8-4e7d-a969-74b4046ebd53/displayicon.png' },
  corrode: { name: 'Corrode', xm: 7e-5, ym: -7e-5, xa: 0.526158, ya: 0.5, image: 'https://media.valorant-api.com/maps/1c18ab1f-420d-0d8b-71d0-77ad3c439115/displayicon.png' },
  fracture: { name: 'Fracture', xm: 7.8e-5, ym: -7.8e-5, xa: 0.556952, ya: 1.155886, image: 'https://media.valorant-api.com/maps/b529448b-4d60-346e-e89e-00a4c527a405/displayicon.png' },
  haven: { name: 'Haven', xm: 7.5e-5, ym: -7.5e-5, xa: 1.09345, ya: 0.642728, image: 'https://media.valorant-api.com/maps/2bee0dc9-4ffe-519b-1cbd-7fbe763a6047/displayicon.png' },
  icebox: { name: 'Icebox', xm: 7.2e-5, ym: -7.2e-5, xa: 0.460214, ya: 0.304687, image: 'https://media.valorant-api.com/maps/e2ad5c54-4114-a870-9641-8ea21279579a/displayicon.png' },
  lotus: { name: 'Lotus', xm: 7.2e-5, ym: -7.2e-5, xa: 0.454789, ya: 0.917752, image: 'https://media.valorant-api.com/maps/2fe4ed3a-450a-948b-6d6b-e89a78e680a9/displayicon.png' },
  pearl: { name: 'Pearl', xm: 7.8e-5, ym: -7.8e-5, xa: 0.480469, ya: 0.916016, image: 'https://media.valorant-api.com/maps/fd267378-4d1d-484f-ff52-77821ed10dc2/displayicon.png' },
  split: { name: 'Split', xm: 7.8e-5, ym: -7.8e-5, xa: 0.842188, ya: 0.697578, image: 'https://media.valorant-api.com/maps/d960549e-485c-e861-8d71-aa9d1aed12a2/displayicon.png' },
  summit: { name: 'Summit', xm: 7.5e-5, ym: -7.5e-5, xa: 0.047401, ya: 0.978891, image: 'https://media.valorant-api.com/maps/756da597-416b-c0f2-f47b-afbdf28670bc/displayicon.png' },
  sunset: { name: 'Sunset', xm: 7.8e-5, ym: -7.8e-5, xa: 0.5, ya: 0.515625, image: 'https://media.valorant-api.com/maps/92584fbe-486a-b1b2-9faa-39b0f486b498/displayicon.png' },
};

const bridgeState = {
  getToken: () => '',
  gameId: 'valorant',
  mapsByKey: new Map(),
  replayCache: new Map(),
  matchCache: new Map(),
};

export function configureCoachBridge({ getToken, gameId = 'valorant', maps = [], mapMeta = null }) {
  bridgeState.getToken = getToken;
  bridgeState.gameId = gameId;
  bridgeState.mapsByKey.clear();
  for (const m of maps || []) {
    if (m?.map_id) bridgeState.mapsByKey.set(String(m.map_id).toLowerCase(), m);
    if (m?.display_name) bridgeState.mapsByKey.set(String(m.display_name).toLowerCase(), m);
  }
  if (mapMeta?.map_id) {
    bridgeState.mapsByKey.set(String(mapMeta.map_id).toLowerCase(), mapMeta);
    if (mapMeta.display_name) bridgeState.mapsByKey.set(String(mapMeta.display_name).toLowerCase(), mapMeta);
  }
}

export function clearCoachBridgeCache() {
  bridgeState.replayCache.clear();
  bridgeState.matchCache.clear();
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function resolveMapMeta(name) {
  const key = decodeURIComponent(String(name || '')).trim().toLowerCase();
  return bridgeState.mapsByKey.get(key) || null;
}

async function getReplayAndMatch(matchId) {
  const token = bridgeState.getToken();
  const gameId = bridgeState.gameId;
  if (!bridgeState.replayCache.has(matchId)) {
    bridgeState.replayCache.set(
      matchId,
      getCoachMatchReplay(token, matchId, gameId).catch((err) => {
        bridgeState.replayCache.delete(matchId);
        throw err;
      }),
    );
  }
  if (!bridgeState.matchCache.has(matchId)) {
    bridgeState.matchCache.set(
      matchId,
      getCoachMatch(token, matchId, gameId).catch(() => null),
    );
  }
  const [doc, rec] = await Promise.all([
    bridgeState.replayCache.get(matchId),
    bridgeState.matchCache.get(matchId),
  ]);
  return { doc, rec };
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

function sliceWorldRound(matchId, doc, rec, roundIdx) {
  const rounds = Array.isArray(doc?.rounds) && doc.rounds.length ? doc.rounds : [{ start: 0, buy_end: 0 }];
  if (roundIdx < 0 || roundIdx >= rounds.length) {
    return { error: `Round ${roundIdx + 1} not found` };
  }
  const rInfo = rounds[roundIdx];
  const t0 = Number(rInfo.buy_end ?? rInfo.start ?? 0);
  const lo = t0 - 3000;
  const hi = roundIdx + 1 < rounds.length ? Number(rounds[roundIdx + 1].start ?? t0 + 150000) : t0 + 150000;
  const rel = (t) => Math.round((Number(t) - t0) / 10) / 100;

  const focusPuuid = pickFocusPuuid(doc, rec);
  const rawTracks = doc?.tracks || {};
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

  // Build shot -> damage hits map (matching biden/server.py _world_shots)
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

  const utility = [];
  for (const u of doc?.utility || []) {
    if (!u) continue;
    const uEnd = u.end ?? u.t;
    if (uEnd < lo || u.t > hi) continue;
    utility.push({
      t: rel(u.t),
      end: rel(uEnd),
      kind: u.kind,
      agent: u.agent,
      at: [Math.round(u.x || 0), Math.round(u.y || 0)],
      z: u.z != null ? Math.round(u.z) : 0,
      radius: u.radius || 420,
      yaw: u.yaw,
    });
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

  const mapName = String(doc?.map || rec?.map_id || 'Bind');
  const mapKey = mapName.toLowerCase();
  const minimap = VALORANT_MINIMAPS[mapKey] || VALORANT_MINIMAPS.bind;

  // Build lightweight intel object from analyzed fights in this round
  const roundFights = (rec?.fights || []).filter((f) => Number(f.round_num) === roundIdx);
  const intelFights = roundFights.map((f) => ({
    t: rel(f.t_ms),
    kind: f.category,
    clues: (f.metrics_json?.intel_clues || []).map((c) => ({
      t: rel(c.t_ms),
      kind: c.kind === 'smoke' ? 'ability' : 'shot',
      label: c.text,
    })),
  }));

  return {
    match_id: matchId,
    map: minimap.name || mapName,
    round: roundIdx,
    rounds: rounds.map((r, i) => ({ n: i, winner: r.winner ?? null })),
    attackers: null,
    winner: rInfo.winner ?? null,
    start: rel(lo),
    end: rel(hi),
    players,
    tracks,
    shots,
    flashes,
    utility,
    abilities,
    kills,
    spike: [],
    minimap: { image: minimap.image, xm: minimap.xm, ym: minimap.ym, xa: minimap.xa, ya: minimap.ya },
    intel: { fights: intelFights },
  };
}

function buildMomentsPayload(matchId, doc, rec) {
  const focusPuuid = pickFocusPuuid(doc, rec);
  const rounds = doc?.rounds || [];
  const fights = rec?.fights || [];
  const mapName = String(doc?.map || rec?.map_id || 'Map');
  const moments = fights.map((f) => {
    const rIdx = Number(f.round_num ?? 0);
    const t0 = Number(rounds[rIdx]?.buy_end ?? rounds[rIdx]?.start ?? 0);
    const tRel = Math.round((Number(f.t_ms || t0) - t0) / 10) / 100;
    const isKill = Boolean(f.metrics_json?.is_kill);
    return {
      match_id: matchId,
      map: mapName,
      round: rIdx,
      t: tRel,
      me: focusPuuid,
      killer: isKill ? focusPuuid : null,
      victim: isKill ? null : focusPuuid,
      category: f.category,
      label: `R${rIdx + 1} · ${f.category} vs ${f.metrics_json?.opponent_agent || f.metrics_json?.opponent_name || 'Enemy'}`,
      tags: f.reel_tags || [],
    };
  });
  return {
    title: `${mapName} · Fight Study`,
    moments,
    top: moments.length,
  };
}

async function handleRoundFlashesGet(matchId, roundIdx) {
  const { doc, rec } = await getReplayAndMatch(matchId);
  const rounds = doc?.rounds || [];
  const rInfo = rounds[roundIdx] || { start: 0, buy_end: 0 };
  const t0 = Number(rInfo.buy_end ?? rInfo.start ?? 0);
  const rel = (t) => Math.round((Number(t) - t0) / 10) / 100;
  const mapName = String(doc?.map || rec?.map_id || 'Bind');
  const grades = (rec?.utility_grades || []).filter((g) => Number(g.round_num) === roundIdx);

  const flashes = grades.map((g, idx) => {
    const bt = g.better_throw_json || {};
    const alt = bt.alternative || null;
    return {
      index: idx,
      grade_id: g.grade_id,
      t: rel(bt.t_ms ?? t0),
      kind: g.ability || 'kayo_flash',
      grade: g.grade || 'C',
      reason: bt.verdict || '',
      enemies_blinded: bt.enemies_blinded ?? 0,
      allies_blinded: bt.allies_blinded ?? 0,
      alternative: alt
        ? {
            kind: alt.kind,
            yaw: alt.yaw_deg,
            pitch: alt.pitch_deg,
            summary: alt.verdict || '',
            forgiving: Boolean(alt.forgiving),
            dodge_ms: alt.dodge_ms,
            pop: alt.pop ? [rel(bt.t_ms ?? t0) + alt.pop[0], alt.pop[1], alt.pop[2], alt.pop[3]] : null,
            path: (alt.path || []).map((pt) => [rel(bt.t_ms ?? t0) + pt[0], pt[1], pt[2], pt[3]]),
            bounces: (alt.bounces || []).map((pt) => [rel(bt.t_ms ?? t0) + pt[0], pt[1], pt[2], pt[3]]),
          }
        : null,
    };
  });
  return jsonResponse({ match_id: matchId, round: roundIdx, map: mapName, flashes });
}

async function handleRoundFlashesPost(matchId, roundIdx, body) {
  const { doc, rec } = await getReplayAndMatch(matchId);
  const world = sliceWorldRound(matchId, doc, rec, roundIdx);
  if (world.error) return jsonResponse(world, 404);
  const idx = Number(body?.index ?? 0);
  const flash = world.flashes[idx];
  if (!flash) return jsonResponse({ error: 'Recorded flash not found' }, 400);

  const casterTracks = world.tracks[flash.puuid] || [];
  let originRow = casterTracks[0];
  let bestDt = Infinity;
  for (const row of casterTracks) {
    const dt = Math.abs(row[0] - flash.t);
    if (dt < bestDt) {
      bestDt = dt;
      originRow = row;
    }
  }
  if (!originRow) return jsonResponse({ error: 'Missing thrower position' }, 422);

  const eyeCm = [originRow[1], originRow[2], originRow[3] + 76];
  const yawDeg = (originRow[4] || 0) + Number(body?.yaw || 0);
  const pitchDeg = Math.max(-89, Math.min(89, (originRow[5] || 0) + Number(body?.pitch || 0)));
  const kind = body?.kind === 'underhand' ? 'underhand' : 'overhand';

  const mapKey = String(world.map || '').toLowerCase();
  const sim = await simulateFlashThrow(bridgeState.getToken(), {
    game_id: bridgeState.gameId,
    map_id: mapKey,
    origin_cm: eyeCm,
    yaw_deg: yawDeg,
    pitch_deg: pitchDeg,
    kind,
  });

  const pop = sim.pop ? [flash.t + sim.pop[0], sim.pop[1], sim.pop[2], sim.pop[3]] : null;
  const path = (sim.path || []).map((pt) => [flash.t + pt[0], pt[1], pt[2], pt[3]]);
  const bounces = (sim.bounces || []).map((pt) => [flash.t + pt[0], pt[1], pt[2], pt[3]]);
  return jsonResponse({ t: flash.t, pop, path, bounces, exposed: [], missing: [], hits: [] });
}

async function handleFlashLabSimulate(body) {
  const mapKey = String(body?.map || '').trim().toLowerCase();
  const origin = body?.origin || body?.origin_cm || [0, 0, 160];
  const sim = await simulateFlashThrow(bridgeState.getToken(), {
    game_id: bridgeState.gameId,
    map_id: mapKey,
    origin_cm: [Number(origin[0]), Number(origin[1]), Number(origin[2])],
    yaw_deg: Number(body?.yaw ?? body?.yaw_deg ?? 0),
    pitch_deg: Number(body?.pitch ?? body?.pitch_deg ?? 0),
    kind: body?.kind === 'underhand' ? 'underhand' : 'overhand',
  });
  return jsonResponse(sim);
}

async function handleFlashLabSaved(method, urlObj, body) {
  const token = bridgeState.getToken();
  const gameId = bridgeState.gameId;
  const mapKey = String(urlObj.searchParams.get('map') || body?.map || 'bind').toLowerCase();
  const res = await listPlaybooks(token, gameId, mapKey);
  const existing = (res.playbooks || []).find((p) => p.map_id === mapKey && p.side === 'attack');
  const saved = Array.isArray(existing?.saved_throws_json) ? existing.saved_throws_json : [];

  if (method === 'GET') {
    return jsonResponse({ map: mapKey, throws: saved });
  }
  if (method === 'POST') {
    const entry = {
      id: body?.id || `fl-${Date.now()}`,
      label: body?.label || `${body?.kind || 'overhand'} (${Math.round(body?.yaw || 0)}° / ${Math.round(body?.pitch || 0)}°)`,
      kind: body?.kind || 'overhand',
      origin_cm: body?.origin || body?.origin_cm || [0, 0, 0],
      yaw_deg: Number(body?.yaw ?? body?.yaw_deg ?? 0),
      pitch_deg: Number(body?.pitch ?? body?.pitch_deg ?? 0),
      verdict: body?.verdict || '',
      saved_at: new Date().toISOString(),
    };
    const next = [...saved, entry].slice(-64);
    await savePlaybook(token, mapKey, 'attack', {
      gameId,
      planJson: existing?.plan_json || {},
      savedThrowsJson: next,
    });
    return jsonResponse({ ok: true, throws: next });
  }
  if (method === 'DELETE') {
    const id = body?.id || urlObj.searchParams.get('id');
    const next = saved.filter((item) => item.id !== id);
    await savePlaybook(token, mapKey, 'attack', {
      gameId,
      planJson: existing?.plan_json || {},
      savedThrowsJson: next,
    });
    return jsonResponse({ ok: true, throws: next });
  }
  return jsonResponse({ error: 'Method not allowed' }, 405);
}

const ALLOWED_MAP_PART_SUFFIXES = new Map([
  ['scene.json.gz', 'scene.json.gz'],
  ['scene0.bin.gz', 'scene0.bin.gz'],
  ['scene1.bin.gz', 'scene1.bin.gz'],
  ['tex.bin', 'tex.bin'],
  ['mesh', 'tri.gz'],
]);

function safeMapAssetUrl(meta, suffix) {
  const root = String(meta?.asset_root || '');
  const displayName = String(meta?.display_name || '');
  if (!root.startsWith('/coach/assets/v/') || root.includes('..') || !displayName || displayName.includes('/')) {
    return null;
  }
  return `${getUrl()}${root}/${encodeURIComponent(`${displayName}.${suffix}`)}`;
}

/**
 * Drop-in fetch replacement for ported engine modules: intercepts `/api/...` routes
 * and serves them from Cozy Commons' authenticated `/coach/...` backend & private map store.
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

  // 1. Map assets: /api/maps3d/:name and /api/maps3d/:name/:part
  const mapPartMatch = path.match(/^\/api\/maps3d\/([^/]+)\/(.+)$/);
  if (mapPartMatch) {
    const meta = resolveMapMeta(mapPartMatch[1]);
    if (!meta) return jsonResponse({ error: `Map "${mapPartMatch[1]}" is not installed` }, 404);
    const suffix = ALLOWED_MAP_PART_SUFFIXES.get(mapPartMatch[2]);
    if (!suffix) return jsonResponse({ error: 'Unsupported map asset part' }, 404);
    const assetUrl = safeMapAssetUrl(meta, suffix);
    if (!assetUrl) return jsonResponse({ error: 'Invalid map asset path' }, 404);
    return globalThis.fetch(assetUrl, {
      headers: { Authorization: `Bearer ${token}` },
      signal: init?.signal,
    });
  }

  const mapMetaMatch = path.match(/^\/api\/maps3d\/([^/]+)$/);
  if (mapMetaMatch) {
    const meta = resolveMapMeta(mapMetaMatch[1]);
    if (!meta) return jsonResponse({ error: `Map "${mapMetaMatch[1]}" is not installed` }, 404);
    const key = String(meta.map_id || mapMetaMatch[1]).toLowerCase();
    const mm = VALORANT_MINIMAPS[key] || VALORANT_MINIMAPS.bind;
    let mapJson = {};
    try {
      const jsonUrl = safeMapAssetUrl(meta, 'json');
      if (jsonUrl) {
        const r = await globalThis.fetch(jsonUrl, {
          headers: { Authorization: `Bearer ${token}` },
          signal: init?.signal,
        });
        if (r.ok) mapJson = await r.json();
      }
    } catch {
      mapJson = {};
    }
    return jsonResponse({
      map: meta.display_name,
      mesh: mapJson,
      scene: mapJson.scene || null,
      minimap: { image: mm.image, xm: mm.xm, ym: mm.ym, xa: mm.xa, ya: mm.ya },
      callouts: [],
      floors: [],
    });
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

  // 6. Optional helper endpoints (graceful fallbacks so playback never stalls)
  if (path.endsWith('/coverage') || path.endsWith('/hold')) {
    return jsonResponse({ cells: [], spots: [], note: 'Coverage preview unavailable for this throw.' });
  }
  if (path === '/api/my-flashes') {
    return jsonResponse({ flashes: [] });
  }
  if (path === '/api/replays') {
    return jsonResponse({ files: [] });
  }

  return jsonResponse({ error: `Unsupported bridge route: ${path}` }, 404);
}

export { improveFlashThrow };
