import type { FeedCard, LaneType, WatchClipV3 } from "../../../src/contracts/watch.ts";

export const TUNER_STORAGE_KEY = "sprout:adaptive-tuner:v1";
export const RING_BUFFER_SIZE = 12;
export const HARD_TAP_DENSITY = 0.25;
export const HARD_REPLAY_THRESHOLD = 3;
export const HARD_STREAK_REQUIRED = 2;
export const EASY_MAX_TAPS = 1;
export const EASY_STREAK_REQUIRED = 3;
export const MIN_BAND = 1;
export const MAX_BAND = 4;
export const DEFAULT_BASE_BAND = 2;
export const EASIER_SPEED = 0.85;

export type NudgeDirection = "easier" | "harder";

export interface ClipAttempt {
  clipId: string;
  band: number;
  uniqueWords: number;
  taps: number;
  replays: number;
  recordedAt: number;
}

export interface LaneTunerState {
  history: ClipAttempt[];
  totalRecorded: number;
  actedAtTotal: number;
  bandOffset: number;
  lastDirection: NudgeDirection | null;
}

export interface TunerStore {
  version: 1;
  lanes: Record<LaneType, LaneTunerState>;
}

export interface TunerNudge {
  direction: NudgeDirection;
  message: string;
  targetBand: number;
  suggestedSpeed: number | null;
  reason: "tap-rate" | "replays" | "easy-streak";
}

export interface TunerEnv {
  storage?: Storage | null;
  now?: () => number;
}

let fallbackStore: TunerStore | null = null;

export function emptyLaneState(): LaneTunerState {
  return {
    history: [],
    totalRecorded: 0,
    actedAtTotal: 0,
    bandOffset: 0,
    lastDirection: null,
  };
}

export function emptyTunerStore(): TunerStore {
  return {
    version: 1,
    lanes: {
      cantonese: emptyLaneState(),
      mandarin: emptyLaneState(),
    },
  };
}

function clampBand(band: number): number {
  return Math.max(MIN_BAND, Math.min(MAX_BAND, Math.round(band)));
}

function resolveStorage(env?: TunerEnv): Storage | null {
  if (env && "storage" in env) return env.storage ?? null;
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function clipUniqueWordCount(clip: WatchClipV3): number {
  const keys = new Set<string>();
  for (const line of clip.lines) {
    for (const word of line.words) {
      keys.add(word.lexKey);
    }
  }
  return keys.size;
}

export function tapDensity(taps: number, uniqueWords: number): number {
  if (!Number.isFinite(uniqueWords) || uniqueWords <= 0) return 0;
  if (!Number.isFinite(taps) || taps <= 0) return 0;
  return Math.min(1, taps / uniqueWords);
}

export function isHardClip(attempt: Pick<ClipAttempt, "taps" | "uniqueWords" | "replays">): boolean {
  return tapDensity(attempt.taps, attempt.uniqueWords) > HARD_TAP_DENSITY || attempt.replays >= HARD_REPLAY_THRESHOLD;
}

export function isEasyClip(attempt: Pick<ClipAttempt, "taps" | "uniqueWords" | "replays">): boolean {
  if (!Number.isFinite(attempt.uniqueWords) || attempt.uniqueWords <= 0) return false;
  if (isHardClip(attempt)) return false;
  return attempt.taps <= EASY_MAX_TAPS && attempt.replays === 0;
}

export function effectiveBand(baseBand: number | null, bandOffset: number): number | null {
  if (bandOffset === 0) return baseBand;
  const anchor = baseBand ?? DEFAULT_BASE_BAND;
  return clampBand(anchor + bandOffset);
}

export function appendClipAttempt(
  state: LaneTunerState,
  input: Omit<ClipAttempt, "recordedAt"> & { recordedAt?: number },
): LaneTunerState {
  const attempt: ClipAttempt = {
    clipId: input.clipId,
    band: clampBand(input.band),
    uniqueWords: Math.max(0, Math.floor(input.uniqueWords)),
    taps: Math.max(0, Math.floor(input.taps)),
    replays: Math.max(0, Math.floor(input.replays)),
    recordedAt: input.recordedAt ?? Date.now(),
  };
  const nextHistory = [...state.history, attempt].slice(-RING_BUFFER_SIZE);
  return {
    ...state,
    history: nextHistory,
    totalRecorded: state.totalRecorded + 1,
  };
}

export function evaluateTunerNudge(
  state: LaneTunerState,
  baseBand: number | null,
  currentSpeed?: number,
): TunerNudge | null {
  const freshCount = Math.max(0, state.totalRecorded - state.actedAtTotal);
  const fresh = freshCount > 0 ? state.history.slice(-Math.min(freshCount, state.history.length)) : [];
  if (fresh.length === 0) return null;

  const currentBand = effectiveBand(baseBand, state.bandOffset) ?? DEFAULT_BASE_BAND;

  if (fresh.length >= HARD_STREAK_REQUIRED) {
    const recentHard = fresh.slice(-HARD_STREAK_REQUIRED);
    if (recentHard.every(isHardClip)) {
      const targetBand = clampBand(currentBand - 1);
      const canLowerBand = targetBand < currentBand;
      const canSlowDown = currentSpeed === undefined || currentSpeed > EASIER_SPEED;
      if (!canLowerBand && !canSlowDown) return null;
      const reason = recentHard.some((sample) => sample.replays >= HARD_REPLAY_THRESHOLD) ? "replays" : "tap-rate";
      return {
        direction: "easier",
        message: "Want a slightly easier clip next?",
        targetBand,
        suggestedSpeed: canSlowDown ? EASIER_SPEED : null,
        reason,
      };
    }
  }

  if (fresh.length >= EASY_STREAK_REQUIRED) {
    const recentEasy = fresh.slice(-EASY_STREAK_REQUIRED);
    if (recentEasy.every(isEasyClip)) {
      const targetBand = clampBand(currentBand + 1);
      if (targetBand <= currentBand) return null;
      return {
        direction: "harder",
        message: "Ready for a faster/richer clip?",
        targetBand,
        suggestedSpeed: null,
        reason: "easy-streak",
      };
    }
  }

  return null;
}

export function evaluateLiveTunerNudge(
  state: LaneTunerState,
  liveAttempt: (Omit<ClipAttempt, "recordedAt"> & { recordedAt?: number }) | null,
  baseBand: number | null,
  currentSpeed?: number,
): TunerNudge | null {
  const committed = evaluateTunerNudge(state, baseBand, currentSpeed);
  if (committed) return committed;
  if (!liveAttempt || !isHardClip(liveAttempt)) return null;
  const preview = appendClipAttempt(state, liveAttempt);
  const liveNudge = evaluateTunerNudge(preview, baseBand, currentSpeed);
  return liveNudge?.direction === "easier" ? liveNudge : null;
}

export function applyNudgeAction(
  state: LaneTunerState,
  action: "accept" | "dismiss",
  nudge: TunerNudge,
  baseBand: number | null,
  recordedDelta = 0,
): LaneTunerState {
  const actedAtTotal = state.totalRecorded + Math.max(0, recordedDelta);
  if (action === "dismiss") {
    return {
      ...state,
      actedAtTotal,
    };
  }
  const anchor = baseBand ?? DEFAULT_BASE_BAND;
  const nextOffset = Math.max(-(MAX_BAND - MIN_BAND), Math.min(MAX_BAND - MIN_BAND, nudge.targetBand - anchor));
  return {
    ...state,
    actedAtTotal,
    bandOffset: nextOffset,
    lastDirection: nudge.direction,
  };
}

export function rankCardsForTargetBand(
  cards: readonly FeedCard[],
  targetBand: number,
  direction?: NudgeDirection | null,
): FeedCard[] {
  const clamped = clampBand(targetBand);
  const indexed = cards.map((card, position) => ({ card, position }));
  indexed.sort((a, b) => {
    if (direction === "harder") {
      const distA = Math.abs(a.card.band - clamped);
      const distB = Math.abs(b.card.band - clamped);
      if (distA !== distB) return distA - distB;
      const richA = a.card.band >= clamped ? 0 : 1;
      const richB = b.card.band >= clamped ? 0 : 1;
      if (richA !== richB) return richA - richB;
      return a.position - b.position;
    }
    if (direction === "easier") {
      const overA = Math.max(0, a.card.band - clamped);
      const overB = Math.max(0, b.card.band - clamped);
      if (overA !== overB) return overA - overB;
      const gapA = Math.abs(a.card.band - clamped);
      const gapB = Math.abs(b.card.band - clamped);
      if (gapA !== gapB) return gapA - gapB;
      return a.position - b.position;
    }
    const stretchA = Math.max(0, a.card.band - clamped);
    const stretchB = Math.max(0, b.card.band - clamped);
    if (stretchA !== stretchB) return stretchA - stretchB;
    return a.position - b.position;
  });
  return indexed.map((entry) => entry.card);
}

function parseLaneState(raw: unknown): LaneTunerState {
  if (!raw || typeof raw !== "object") return emptyLaneState();
  const obj = raw as Partial<LaneTunerState>;
  const history: ClipAttempt[] = [];
  if (Array.isArray(obj.history)) {
    for (const item of obj.history) {
      if (
        item &&
        typeof item === "object" &&
        typeof item.clipId === "string" &&
        item.clipId.length > 0 &&
        typeof item.band === "number" &&
        typeof item.uniqueWords === "number" &&
        typeof item.taps === "number" &&
        typeof item.replays === "number"
      ) {
        history.push({
          clipId: item.clipId,
          band: clampBand(item.band),
          uniqueWords: Math.max(0, Math.floor(item.uniqueWords)),
          taps: Math.max(0, Math.floor(item.taps)),
          replays: Math.max(0, Math.floor(item.replays)),
          recordedAt: typeof item.recordedAt === "number" ? item.recordedAt : 0,
        });
      }
    }
  }
  const trimmedHistory = history.slice(-RING_BUFFER_SIZE);
  const totalRecorded =
    typeof obj.totalRecorded === "number" && Number.isFinite(obj.totalRecorded) && obj.totalRecorded >= trimmedHistory.length
      ? Math.floor(obj.totalRecorded)
      : trimmedHistory.length;
  const actedAtTotal =
    typeof obj.actedAtTotal === "number" && Number.isFinite(obj.actedAtTotal) && obj.actedAtTotal >= 0
      ? Math.min(totalRecorded, Math.floor(obj.actedAtTotal))
      : 0;
  const bandOffset =
    typeof obj.bandOffset === "number" && Number.isFinite(obj.bandOffset)
      ? Math.max(-(MAX_BAND - MIN_BAND), Math.min(MAX_BAND - MIN_BAND, Math.round(obj.bandOffset)))
      : 0;
  const lastDirection = obj.lastDirection === "easier" || obj.lastDirection === "harder" ? obj.lastDirection : null;

  return {
    history: trimmedHistory,
    totalRecorded,
    actedAtTotal,
    bandOffset,
    lastDirection,
  };
}

export function loadTunerStore(env?: TunerEnv): TunerStore {
  const storage = resolveStorage(env);
  if (!storage) return fallbackStore ?? emptyTunerStore();
  try {
    const raw = storage.getItem(TUNER_STORAGE_KEY);
    if (!raw) return emptyTunerStore();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== 1) {
      return emptyTunerStore();
    }
    const lanes = (parsed as { lanes?: Record<string, unknown> }).lanes;
    return {
      version: 1,
      lanes: {
        cantonese: parseLaneState(lanes?.cantonese),
        mandarin: parseLaneState(lanes?.mandarin),
      },
    };
  } catch {
    return emptyTunerStore();
  }
}

export function saveTunerStore(store: TunerStore, env?: TunerEnv): void {
  const storage = resolveStorage(env);
  if (!storage) {
    fallbackStore = store;
    return;
  }
  try {
    storage.setItem(TUNER_STORAGE_KEY, JSON.stringify(store));
  } catch {
    fallbackStore = store;
  }
}

export function clearTunerStore(env?: TunerEnv): void {
  fallbackStore = null;
  const storage = resolveStorage(env);
  if (storage) {
    try {
      storage.removeItem(TUNER_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  }
}
