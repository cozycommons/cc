import { getUrl } from '../api';

function authHeaders(token, extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

async function coachFetch(token, path, options = {}) {
  const response = await fetch(`${getUrl()}${path}`, {
    ...options,
    headers: authHeaders(token, options.headers || {}),
  });
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const body = await response.json();
      if (body?.detail) detail = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail);
    } catch {
      // Ignore non-JSON error bodies.
    }
    throw new Error(detail);
  }
  return response.json();
}

async function publicCoachFetch(path, options = {}) {
  const response = await fetch(`${getUrl()}${path}`, options);
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const body = await response.json();
      if (body?.detail) detail = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail);
    } catch {
      // Ignore non-JSON error bodies.
    }
    throw new Error(detail);
  }
  return response.json();
}

export function getCoachHealth(token) {
  return coachFetch(token, '/coach/health');
}

export function getCoachBootstrap(token, gameId = 'valorant') {
  return coachFetch(token, `/coach/bootstrap?game_id=${encodeURIComponent(gameId)}`);
}

export function getCoachProfile(token, gameId = 'valorant') {
  return coachFetch(token, `/coach/profile?game_id=${encodeURIComponent(gameId)}`);
}

export function saveCoachProfile(
  token,
  { gameId = 'valorant', handle = '', accounts, region = '', primaryRole = '', primaryAgents = [], cueSettings = {} },
) {
  const payload = {
    game_id: gameId,
    handle,
    region,
    primary_role: primaryRole,
    primary_agents: primaryAgents,
    cue_settings: cueSettings,
  };
  if (accounts !== undefined) {
    payload.accounts = accounts;
  }
  return coachFetch(token, '/coach/profile', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function listCoachMaps(token, gameId = 'valorant') {
  const qs = gameId ? `?game_id=${encodeURIComponent(gameId)}` : '';
  return coachFetch(token, `/coach/maps${qs}`);
}

export function listCoachMatches(token, gameId = 'valorant', limit = 30) {
  return coachFetch(token, `/coach/matches?game_id=${encodeURIComponent(gameId)}&limit=${limit}`);
}

export function getCoachMatch(token, matchId, gameId = 'valorant') {
  return coachFetch(token, `/coach/matches/${encodeURIComponent(matchId)}?game_id=${encodeURIComponent(gameId)}`);
}

export function getCoachMatchReplay(token, matchId, gameId = 'valorant') {
  return coachFetch(token, `/coach/matches/${encodeURIComponent(matchId)}/replay?game_id=${encodeURIComponent(gameId)}`);
}

export function analyzeCoachMatch(token, matchId, gameId = 'valorant') {
  return coachFetch(token, `/coach/matches/${encodeURIComponent(matchId)}/analyze?game_id=${encodeURIComponent(gameId)}`, {
    method: 'POST',
  });
}

export function pinCoachReplay(token, matchId, pinned, gameId = 'valorant') {
  return coachFetch(token, `/coach/matches/${encodeURIComponent(matchId)}/pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ game_id: gameId, pinned }),
  });
}

export function createCoachMatchShare(token, matchId, { gameId = 'valorant', rotate = false } = {}) {
  return coachFetch(token, `/coach/matches/${encodeURIComponent(matchId)}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ game_id: gameId, rotate }),
  });
}

export function revokeCoachMatchShare(token, matchId, gameId = 'valorant') {
  return coachFetch(
    token,
    `/coach/matches/${encodeURIComponent(matchId)}/share?game_id=${encodeURIComponent(gameId)}`,
    { method: 'DELETE' },
  );
}

export function getSharedCoachMatch(shareToken) {
  return publicCoachFetch(`/coach/shared/${encodeURIComponent(shareToken)}`);
}

export function getSharedCoachReplay(shareToken) {
  return publicCoachFetch(`/coach/shared/${encodeURIComponent(shareToken)}/replay`);
}

export function simulateSharedFlashThrow(shareToken, payload) {
  return publicCoachFetch(`/coach/shared/${encodeURIComponent(shareToken)}/flash/simulate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function getPublicCoachBootstrap(gameId = 'valorant', player = '') {
  const params = new URLSearchParams({ game_id: gameId });
  if (player) params.set('player', player);
  return publicCoachFetch(`/coach/public/bootstrap?${params.toString()}`);
}

export function getPublicCoachMatch(matchId, gameId = 'valorant') {
  return publicCoachFetch(`/coach/public/matches/${encodeURIComponent(matchId)}?game_id=${encodeURIComponent(gameId)}`);
}

export function getPublicCoachReplay(matchId, gameId = 'valorant') {
  return publicCoachFetch(`/coach/public/matches/${encodeURIComponent(matchId)}/replay?game_id=${encodeURIComponent(gameId)}`);
}

export function simulatePublicFlashThrow(payload) {
  return publicCoachFetch('/coach/public/flash/simulate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function beginReplayUpload(token, { gameId = 'valorant', matchId, expectedSha256, expectedBytes }) {
  return coachFetch(token, '/coach/uploads/begin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      game_id: gameId,
      match_id: matchId,
      expected_sha256: expectedSha256,
      expected_bytes: expectedBytes,
    }),
  });
}

export function finalizeReplayUpload(token, uploadId, meta = {}) {
  return coachFetch(token, `/coach/uploads/${encodeURIComponent(uploadId)}/finalize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(meta),
  });
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function maybeGzipJsonUpload(file, rawBuffer) {
  const bytes = new Uint8Array(rawBuffer);
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (isGzip || !/\.json$/i.test(file?.name || '')) return rawBuffer;
  if (typeof CompressionStream !== 'function') {
    throw new Error('This browser cannot compress plain .json files automatically; please upload a .json.gz replay.');
  }
  const compressedStream = new Blob([rawBuffer]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(compressedStream).arrayBuffer();
}

export async function uploadParsedReplayFile(token, file, { gameId = 'valorant', matchId } = {}) {
  const raw = await maybeGzipJsonUpload(file, await file.arrayBuffer());
  const sha = await sha256Hex(raw);
  const baseName = (matchId || file.name.replace(/\.json\.gz$/i, '').replace(/\.[^.]+$/, '')).trim();
  const resolvedId =
    baseName
      .replace(/[^A-Za-z0-9._:-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 128) || `replay-${Date.now()}`;
  const began = await beginReplayUpload(token, {
    gameId,
    matchId: resolvedId,
    expectedSha256: sha,
    expectedBytes: raw.byteLength,
  });

  // Intentionally sends ZERO Authorization or Cookie headers to the presigned Storage URL.
  const putRes = await fetch(began.upload_url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/gzip' },
    body: raw,
  });
  if (!putRes.ok) {
    throw new Error(`Replay upload failed (HTTP ${putRes.status})`);
  }
  return finalizeReplayUpload(token, began.upload_id);
}

export function simulateFlashThrow(token, payload) {
  return coachFetch(token, '/coach/flash/simulate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function checkFlashHold(token, payload) {
  return coachFetch(token, '/coach/flash/hold', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function checkPublicFlashHold(payload) {
  const response = await fetch(`${getUrl()}/coach/public/flash/hold`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJson(response);
}

export async function checkSharedFlashHold(shareToken, payload) {
  const response = await fetch(`${getUrl()}/coach/shared/${encodeURIComponent(shareToken)}/flash/hold`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJson(response);
}

export async function listMatchNotes(matchId, { token = '', gameId = 'valorant', shareToken = null } = {}) {
  if (shareToken) {
    const response = await fetch(`${getUrl()}/coach/shared/${encodeURIComponent(shareToken)}/notes`);
    return parseJson(response);
  }
  if (token) {
    return coachFetch(
      token,
      `/coach/matches/${encodeURIComponent(matchId)}/notes?game_id=${encodeURIComponent(gameId)}`,
    );
  }
  const response = await fetch(
    `${getUrl()}/coach/public/matches/${encodeURIComponent(matchId)}/notes?game_id=${encodeURIComponent(gameId)}`,
  );
  return parseJson(response);
}

export function addMatchNote(token, matchId, { gameId = 'valorant', roundNum = 0, tSec = 0, mode = 'round', tag = 'note', text }) {
  return coachFetch(token, `/coach/public/matches/${encodeURIComponent(matchId)}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      game_id: gameId,
      round_num: roundNum,
      t_sec: tSec,
      mode,
      tag,
      text,
    }),
  });
}

export function deleteMatchNote(token, matchId, noteId, { gameId = 'valorant' } = {}) {
  return coachFetch(
    token,
    `/coach/public/matches/${encodeURIComponent(matchId)}/notes/${encodeURIComponent(noteId)}?game_id=${encodeURIComponent(gameId)}`,
    { method: 'DELETE' },
  );
}

export function improveFlashThrow(token, payload) {
  return coachFetch(token, '/coach/flash/improve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function getCoachInsights(token, gameId = 'valorant') {
  return coachFetch(token, `/coach/insights?game_id=${encodeURIComponent(gameId)}`);
}

export function listPlaybooks(token, gameId = 'valorant', mapId = null) {
  const params = new URLSearchParams({ game_id: gameId });
  if (mapId) params.set('map_id', mapId);
  return coachFetch(token, `/coach/playbooks?${params.toString()}`);
}

export function savePlaybook(token, mapId, side, { gameId = 'valorant', planJson, savedThrowsJson }) {
  return coachFetch(token, `/coach/playbooks/${encodeURIComponent(mapId)}/${encodeURIComponent(side)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      game_id: gameId,
      plan_json: planJson,
      saved_throws_json: savedThrowsJson,
    }),
  });
}

export function getCues(token, gameId = 'valorant') {
  return coachFetch(token, `/coach/cues?game_id=${encodeURIComponent(gameId)}`);
}

export function saveCues(token, { gameId = 'valorant', activeCues, readinessLog, receipts }) {
  return coachFetch(token, '/coach/cues', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      game_id: gameId,
      active_cues: activeCues,
      readiness_log: readinessLog,
      receipts,
    }),
  });
}

export function listPracticeRuns(token, gameId = 'valorant', limit = 30) {
  return coachFetch(token, `/coach/practice?game_id=${encodeURIComponent(gameId)}&limit=${limit}`);
}

export function addPracticeRun(token, { gameId = 'valorant', source = 'coach_native', drillType, scoreJson = {} }) {
  return coachFetch(token, '/coach/practice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      game_id: gameId,
      source,
      drill_type: drillType,
      score_json: scoreJson,
    }),
  });
}

export async function fetchPrivateMapAsset(token, assetRoot, filename, { signal } = {}) {
  const response = await fetch(`${getUrl()}${assetRoot}/${encodeURIComponent(filename)}`, {
    headers: authHeaders(token),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Asset ${filename} failed (HTTP ${response.status})`);
  }
  return response;
}
