import { writeStored } from "../courseProgress";

export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;
export type PlaybackRate = (typeof PLAYBACK_RATES)[number];

export interface PlaybackEntry {
  t: number;
  d?: number;
  at: number;
}

const POSITIONS_KEY = "playback-positions";
const RATE_KEY = "playback-rate";
const MANUAL_UNDONE_KEY = "manual-undone";
const MAX_ENTRIES = 200;
const MIN_RESUME_SEC = 5;
const END_MARGIN_SEC = 8;

function readRaw(userId: string | null, name: string): unknown {
  try {
    const raw = window.localStorage.getItem(`sprout:${userId ?? "local"}:${name}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function hashOpaque(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function lessonMediaKey(lessonId: string, videoId?: string): string {
  return videoId ? `lesson:${lessonId}:${videoId}` : `lesson:${lessonId}`;
}

export function showMediaKey(showId: string): string {
  return `show:${showId}`;
}

export function extraMediaKey(libraryId: string, memberPath: string): string {
  return `item:${hashOpaque(libraryId)}:${hashOpaque(memberPath)}`;
}

function isPlaybackEntry(value: unknown): value is PlaybackEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.t !== "number" || !Number.isFinite(candidate.t) || candidate.t < 0) return false;
  if (typeof candidate.at !== "number" || !Number.isFinite(candidate.at)) return false;
  if (candidate.d !== undefined && (typeof candidate.d !== "number" || !Number.isFinite(candidate.d) || candidate.d < 0)) {
    return false;
  }
  return true;
}

function isSafeKey(key: string): boolean {
  return /^(?:lesson|show|item):[^\s/\\]+$/.test(key) && !key.includes("http") && !key.includes("ticket");
}

export function loadAllPlaybackEntries(userId: string | null): Record<string, PlaybackEntry> {
  const parsed = readRaw(userId, POSITIONS_KEY);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const result: Record<string, PlaybackEntry> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (isSafeKey(key) && isPlaybackEntry(value)) {
      result[key] = value;
    }
  }
  return result;
}

export function loadPlaybackEntry(userId: string | null, mediaKey: string): PlaybackEntry | null {
  if (!isSafeKey(mediaKey)) return null;
  const entry = loadAllPlaybackEntries(userId)[mediaKey];
  if (!entry) return null;
  if (entry.t < MIN_RESUME_SEC) return null;
  if (entry.d && entry.d > 20 && entry.t >= entry.d - END_MARGIN_SEC) return null;
  return entry;
}

export function loadPlaybackPosition(userId: string | null, mediaKey: string): number {
  return loadPlaybackEntry(userId, mediaKey)?.t ?? 0;
}

export function savePlaybackPosition(
  userId: string | null,
  mediaKey: string,
  seconds: number,
  duration?: number,
): void {
  if (!isSafeKey(mediaKey) || !Number.isFinite(seconds) || seconds < 0) return;
  const entries = loadAllPlaybackEntries(userId);
  const finiteDuration =
    typeof duration === "number" && Number.isFinite(duration) && duration > 0
      ? Math.floor(duration)
      : entries[mediaKey]?.d;
  const wholeSeconds = Math.floor(seconds);

  if (wholeSeconds < MIN_RESUME_SEC || (finiteDuration !== undefined && finiteDuration > 20 && wholeSeconds >= finiteDuration - END_MARGIN_SEC)) {
    if (mediaKey in entries) {
      delete entries[mediaKey];
      writeStored(userId, POSITIONS_KEY, entries);
    }
    return;
  }

  entries[mediaKey] = {
    t: wholeSeconds,
    ...(finiteDuration !== undefined ? { d: finiteDuration } : {}),
    at: Date.now(),
  };

  const keys = Object.keys(entries);
  if (keys.length > MAX_ENTRIES) {
    keys.sort((a, b) => (entries[a]?.at ?? 0) - (entries[b]?.at ?? 0));
    for (const stale of keys.slice(0, keys.length - MAX_ENTRIES)) {
      delete entries[stale];
    }
  }

  writeStored(userId, POSITIONS_KEY, entries);
}

export function clearPlaybackPosition(userId: string | null, mediaKey: string): void {
  if (!isSafeKey(mediaKey)) return;
  const entries = loadAllPlaybackEntries(userId);
  if (!(mediaKey in entries)) return;
  delete entries[mediaKey];
  writeStored(userId, POSITIONS_KEY, entries);
}

export function loadPlaybackRate(userId: string | null): PlaybackRate {
  const parsed = readRaw(userId, RATE_KEY);
  const found = PLAYBACK_RATES.find((rate) => rate === parsed);
  return found ?? 1;
}

export function savePlaybackRate(userId: string | null, rate: PlaybackRate): void {
  writeStored(userId, RATE_KEY, rate);
}

export function loadManualUndone(userId: string | null): Set<string> {
  const parsed = readRaw(userId, MANUAL_UNDONE_KEY);
  return Array.isArray(parsed)
    ? new Set(parsed.filter((entry): entry is string => typeof entry === "string"))
    : new Set();
}

export function recordManualLessonChoice(
  userId: string | null,
  lessonId: string,
  completed: boolean,
): Set<string> {
  const next = loadManualUndone(userId);
  if (completed) next.delete(lessonId);
  else next.add(lessonId);
  writeStored(userId, MANUAL_UNDONE_KEY, [...next]);
  return next;
}

export function isNearVideoEnd(currentTime: number, duration: number): boolean {
  if (!Number.isFinite(currentTime) || !Number.isFinite(duration) || duration <= 0) return false;
  if (duration < 10) return currentTime >= duration - 1;
  return currentTime / duration >= 0.9 || (duration >= 30 && duration - currentTime <= 15);
}
