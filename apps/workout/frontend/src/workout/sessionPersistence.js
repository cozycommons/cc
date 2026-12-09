import { workoutStorageKey } from './account';

import {
  SESSION_SOURCE,
  canonicalSessionFromLegacyBlocks,
  createCanonicalSession,
  legacyBlocksFromCanonicalSession,
} from './sessionModel';
const CURRENT_SESSION_STORAGE_KEY = 'currentSession';
const COMPLETED_SESSION_STORAGE_PREFIX = 'sessions:';

function readJson(key) {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(workoutStorageKey(key));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(key, value) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(workoutStorageKey(key), JSON.stringify(value));
  } catch {
    // Ignore quota / serialization failures to avoid blocking the UI.
  }
}

function removeKey(key) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(workoutStorageKey(key));
  } catch {
    // Ignore storage failures to avoid blocking the UI.
  }
}

function phaseFromState(state) {
  if (state === 'INTER_EXERCISE_REST') return 'inter_rest';
  if (state === 'BETWEEN_ROUND_REST') return 'round_rest';
  if (state) return 'exercise';
  return null;
}

function stateFromPhase(phase) {
  if (phase === 'inter_rest') return 'INTER_EXERCISE_REST';
  if (phase === 'round_rest') return 'BETWEEN_ROUND_REST';
  if (phase === 'exercise') return 'DOING_A1';
  return null;
}

function activeExerciseIndexFromState(state) {
  return state === 'DOING_A2' || state === 'INTER_EXERCISE_REST' ? 1 : 0;
}

function toCanonicalSession(session) {
  if (!session || typeof session !== 'object') return null;
  const source = session.source || (Array.isArray(session.groups) ? session.source : SESSION_SOURCE.RESTORED);
  const canonical = Array.isArray(session.groups) && session.groups.length
    ? createCanonicalSession({ ...session, source })
    : canonicalSessionFromLegacyBlocks({ ...session, source });
  return canonical?.groups?.length ? canonical : null;
}

function getLegacyBlocks(session, canonicalSession, progress = {}) {
  if (Array.isArray(progress.groups) || Array.isArray(session?.groups)) {
    return legacyBlocksFromCanonicalSession(canonicalSession);
  }
  if (Array.isArray(progress.blocks) && progress.blocks.length) return progress.blocks;
  if (Array.isArray(session?.blocks) && session.blocks.length) return session.blocks;
  return legacyBlocksFromCanonicalSession(canonicalSession);
}

function normalizeProgress(session, progressSnapshot, canonicalSession) {
  const progress = progressSnapshot && typeof progressSnapshot === 'object'
    ? progressSnapshot
    : {};
  const blocks = getLegacyBlocks(session, canonicalSession, progress);
  const parsedRestStartedAt = new Date(progress.restStartedAt || '').getTime();
  const timestampMap = (value) =>
    value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const blockIndex = Number.isInteger(progress.blockIndex)
    ? progress.blockIndex
    : (Number.isInteger(progress.groupIndex) ? progress.groupIndex : 0);
  const state = progress.state || stateFromPhase(progress.phase);

  return {
    blocks,
    groups: canonicalSession?.groups || [],
    blockIndex,
    groupIndex: blockIndex,
    round: Number.isInteger(progress.round) && progress.round > 0 ? progress.round : 1,
    state,
    phase: progress.phase || phaseFromState(state),
    activeExerciseIndex: Number.isInteger(progress.activeExerciseIndex)
      ? progress.activeExerciseIndex
      : activeExerciseIndexFromState(state),
    setLogs: progress.setLogs && typeof progress.setLogs === 'object' ? progress.setLogs : {},
    startedAt: progress.startedAt || new Date().toISOString(),
    restStartedAt: Number.isFinite(parsedRestStartedAt)
      ? new Date(parsedRestStartedAt).toISOString()
      : null,
    exerciseStartedAt: timestampMap(progress.exerciseStartedAt),
    liftStartedAt: timestampMap(progress.liftStartedAt),
  };
}

export function isSessionCompleted(sessionId) {
  return Boolean(sessionId && readJson(`${COMPLETED_SESSION_STORAGE_PREFIX}${sessionId}`));
}

export function toCurrentSessionSnapshot(session, progressSnapshot = null) {
  if (!session?.id || isSessionCompleted(session.id)) return null;
  const progress = progressSnapshot ?? session.resumeProgress;
  const runtimeSession = Array.isArray(progress?.groups)
    ? { ...session, groups: progress.groups }
    : session;
  const canonicalSession = toCanonicalSession(runtimeSession);
  if (!canonicalSession) return null;

  const normalizedProgress = normalizeProgress(
    session,
    progress,
    canonicalSession,
  );
  if (!Array.isArray(normalizedProgress.blocks) || !normalizedProgress.blocks.length) {
    return null;
  }

  return {
    id: canonicalSession.id,
    source: canonicalSession.source,
    blocks: normalizedProgress.blocks,
    groups: canonicalSession.groups,
    timeBudget: canonicalSession.timeBudget || 'medium',
    tomorrow: canonicalSession.tomorrow || session.tomorrow || 'rest',
    title: canonicalSession.title || session.title || session.name || 'Workout Session',
    startTime: canonicalSession.startTime || session.startTime || null,
    resumeProgress: normalizedProgress,
    updatedAt: session.updatedAt || new Date().toISOString(),
  };
}

export function toActiveSessionPersistencePayload(session, progressSnapshot = null) {
  const snapshot = toCurrentSessionSnapshot(session, progressSnapshot);
  if (!snapshot) return null;
  return {
    session_id: snapshot.id,
    session: {
      id: snapshot.id,
      source: snapshot.source,
      groups: snapshot.groups,
      blocks: snapshot.blocks,
      timeBudget: snapshot.timeBudget,
      tomorrow: snapshot.tomorrow,
      title: snapshot.title,
      startTime: snapshot.startTime,
    },
    progress: snapshot.resumeProgress,
  };
}

export function loadCurrentSessionSnapshot() {
  const parsed = readJson(CURRENT_SESSION_STORAGE_KEY);
  if (!parsed || typeof parsed !== 'object') return null;
  if (isSessionCompleted(parsed.id)) {
    clearCurrentSessionSnapshot();
    return null;
  }
  const snapshot = toCurrentSessionSnapshot(parsed, parsed.resumeProgress);
  if (!snapshot) return null;
  return {
    ...snapshot,
    updatedAt: parsed.updatedAt || snapshot.updatedAt,
  };
}

export function saveCurrentSessionSnapshot(session, progressSnapshot = null) {
  const snapshot = toCurrentSessionSnapshot(session, progressSnapshot);
  if (!snapshot) return null;
  writeJson(CURRENT_SESSION_STORAGE_KEY, snapshot);
  return snapshot;
}

export function clearCurrentSessionSnapshot() {
  removeKey(CURRENT_SESSION_STORAGE_KEY);
}

export function saveCompletedSessionSnapshot(sessionId, record) {
  if (!sessionId || !record) return;
  writeJson(`${COMPLETED_SESSION_STORAGE_PREFIX}${sessionId}`, record);
}
