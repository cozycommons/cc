import { getWorkoutAccount, subscribeWorkoutAccountChange, workoutStorageKey } from './account.js';
import { clearActiveWorkoutSession, saveActiveWorkoutSession } from './api.js';

import { accountEpoch, isAccountEpoch } from './queryCache.js';
import { getSessions } from './store.js';

import {
  SESSION_SOURCE,
  canonicalSessionFromLegacyBlocks,
  createCanonicalSession,
  legacyBlocksFromCanonicalSession,
} from './sessionModel.js';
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
  if (typeof window === 'undefined') return false;
  try {
    localStorage.setItem(workoutStorageKey(key), JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function removeKey(key) {
  if (typeof window === 'undefined') return false;
  try {
    localStorage.removeItem(workoutStorageKey(key));
    return true;
  } catch {
    return false;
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

function hasCompletedSessionRecord(sessionId) {
  return getSessions().some(record => (record.session_id || record.id) === sessionId);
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
    updatedAt: normalizeSessionTimestamp(session.updatedAt) || new Date().toISOString(),
    hasRemoteSync: session.hasRemoteSync === true,
    localDirty: typeof session.localDirty === 'boolean' ? session.localDirty : session.hasRemoteSync !== true,
    lastSyncedUpdatedAt: normalizeSessionTimestamp(session.lastSyncedUpdatedAt),
  };
}

export function toActiveSessionPersistencePayload(session, progressSnapshot = null) {
  const snapshot = toCurrentSessionSnapshot(session, progressSnapshot);
  if (!snapshot) return null;
  return persistencePayload(snapshot);
}

function persistencePayload(snapshot) {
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
  if (isSessionCompleted(parsed.id) || hasCompletedSessionRecord(parsed.id)) {
    clearCurrentSessionSnapshot();
    return null;
  }
  return toCurrentSessionSnapshot(parsed, parsed.resumeProgress);
}

export function normalizeSessionTimestamp(value) {
  if (typeof value !== 'string' || !value) return null;
  const iso = value.replace(' ', 'T');
  const millis = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}

export function reconcileActiveSession(active) {
  const local = loadCurrentSessionSnapshot();
  if (active === null && local?.hasRemoteSync && !local.localDirty) {
    clearCurrentSessionSnapshot();
    return null;
  }
  if (!active?.session_id) return local;
  if (local?.id !== active.session_id && hasCompletedSessionRecord(active.session_id)) return local;

  const updatedAt = normalizeSessionTimestamp(active.updated_at);
  if (local?.id === active.session_id && (local.localDirty || (updatedAt && local.updatedAt > updatedAt))) {
    return { ...local, localDirty: true };
  }
  const remote = toCurrentSessionSnapshot({
    ...active.session,
    id: active.session_id,
    resumeProgress: active.progress,
    updatedAt,
    hasRemoteSync: true,
    localDirty: false,
    lastSyncedUpdatedAt: updatedAt,
  });
  if (remote) writeJson(CURRENT_SESSION_STORAGE_KEY, remote);
  return remote ?? local;
}

export function saveCurrentSessionSnapshot(session, progressSnapshot = null) {
  const snapshot = toCurrentSessionSnapshot(session, progressSnapshot);
  return Boolean(snapshot && writeJson(CURRENT_SESSION_STORAGE_KEY, snapshot));
}

export function clearCurrentSessionSnapshot(sessionId) {
  if (sessionId && readJson(CURRENT_SESSION_STORAGE_KEY)?.id !== sessionId) return false;
  return removeKey(CURRENT_SESSION_STORAGE_KEY);
}

export function saveCompletedSessionSnapshot(sessionId, record) {
  return Boolean(sessionId && record && writeJson(`${COMPLETED_SESSION_STORAGE_PREFIX}${sessionId}`, record));
}

export function createActiveSessionWriter(write, delay = 300) {
  let timer;
  let queued;
  let ready = false;
  const inFlight = new Set();

  function drain(keepalive = false) {
    if (!queued || !ready || (!keepalive && inFlight.size)) return;
    if (keepalive && [...inFlight].some(request => request.keepalive)) return;
    const { payload, onSaved, onConflict } = queued;
    const canKeepalive = keepalive && new TextEncoder().encode(JSON.stringify(payload)).length < 60_000;
    if (inFlight.size && !canKeepalive) return;
    queued = undefined;
    ready = false;
    const request = { sessionId: payload.session_id, keepalive: canKeepalive };
    inFlight.add(request);
    request.settled = (async () => {
      try {
        const response = await write(payload, { keepalive: canKeepalive });
        onSaved?.(response);
      } catch (error) {
        if (error.status === 409) onConflict?.();
        else if (!error.isAuthError) console.warn('Failed to sync active workout progress.', error);
      } finally {
        inFlight.delete(request);
        drain();
      }
    })();
  }

  return {
    queue(payload, { onSaved, onConflict } = {}) {
      queued = { payload, onSaved, onConflict };
      ready = false;
      clearTimeout(timer);
      timer = setTimeout(() => {
        ready = true;
        drain();
      }, delay);
    },
    flush({ keepalive = false } = {}) {
      clearTimeout(timer);
      ready = true;
      drain(keepalive);
    },
    cancel(sessionId) {
      if (!sessionId || queued?.payload.session_id === sessionId) {
        clearTimeout(timer);
        queued = undefined;
        ready = false;
      }
      const requests = [...inFlight].filter(request => !sessionId || request.sessionId === sessionId);
      if (requests.length) return Promise.all(requests.map(request => request.settled));
    },
  };
}

let activeWriter;

subscribeWorkoutAccountChange(() => {
  activeWriter?.cancel();
  activeWriter = undefined;
});

export function persistActiveSessionProgress(session, progress, onConflict) {
  const account = getWorkoutAccount();
  const snapshot = toCurrentSessionSnapshot(session, progress);
  if (!snapshot || !account) return false;

  const epoch = accountEpoch(account);
  if (!activeWriter) {
    activeWriter = {
      ...createActiveSessionWriter((payload, options) => saveActiveWorkoutSession(payload, { ...options, account, epoch })),
      id: crypto.randomUUID(),
      revision: 0,
    };
  }
  const writer = activeWriter;
  const previous = readJson(CURRENT_SESSION_STORAGE_KEY);
  const sameSession = previous?.id === snapshot.id;
  const updatedAt = new Date(Math.max(Date.now(), sameSession ? Date.parse(previous.updatedAt) + 1 || 0 : 0)).toISOString();
  const local = {
    ...snapshot,
    localDirty: true,
    hasRemoteSync: sameSession ? previous.hasRemoteSync === true : snapshot.hasRemoteSync,
    lastSyncedUpdatedAt: sameSession ? normalizeSessionTimestamp(previous.lastSyncedUpdatedAt) : snapshot.lastSyncedUpdatedAt,
    updatedAt,
  };
  const saved = writeJson(CURRENT_SESSION_STORAGE_KEY, local);
  const revision = ++writer.revision;
  const isCurrent = () => getWorkoutAccount() === account && isAccountEpoch(account, epoch) && activeWriter === writer;
  writer.queue({ ...persistencePayload(local), writer_id: writer.id, revision }, {
    onSaved(remote) {
      if (!saved || !isCurrent() || revision !== writer.revision || remote?.session_id !== local.id) return;
      const latest = readJson(CURRENT_SESSION_STORAGE_KEY);
      const syncedAt = normalizeSessionTimestamp(remote.updated_at);
      if (latest?.updatedAt === updatedAt && JSON.stringify(latest) === JSON.stringify(local)) {
        saveCurrentSessionSnapshot({
          ...latest, updatedAt: syncedAt ?? latest.updatedAt, localDirty: false, lastSyncedUpdatedAt: syncedAt, hasRemoteSync: true,
        });
      }
    },
    onConflict() {
      if (!isCurrent()) return;
      writer.cancel(local.id);
      clearCurrentSessionSnapshot(local.id);
      onConflict?.();
    },
  });
  return saved;
}

export function cancelPendingActiveSessionSync(sessionId) {
  return activeWriter?.cancel(sessionId);
}

export function discardActiveSession(sessionId) {
  cancelPendingActiveSessionSync(sessionId);
  clearCurrentSessionSnapshot(sessionId);
  return clearActiveWorkoutSession(sessionId, { writerId: activeWriter?.id });
}

export function listenForActiveSessionFlush() {
  const flush = () => activeWriter?.flush({ keepalive: true });
  const flushOnHide = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  document.addEventListener('visibilitychange', flushOnHide);
  window.addEventListener('pagehide', flush);
  return () => {
    document.removeEventListener('visibilitychange', flushOnHide);
    window.removeEventListener('pagehide', flush);
  };
}
