import {
  BitesManifest,
  FeedManifest,
  WatchClipV3,
  type FeedCard,
  type LaneType,
  type MediaRef,
} from "../../../src/contracts/watch.ts";
import { LearningGraph } from "../../../src/contracts/graph.ts";
import { isSafeFridgeMemberPath } from "../fridgeData";

export const OFFLINE_CACHE_NAME = "sprout-offline-v1";
export const OFFLINE_KEY_ORIGIN = "https://sprout.offline";
export const MAX_OFFLINE_BYTES = 60 * 1024 * 1024;
export const DEFAULT_OFFLINE_CLIP_COUNT = 5;

const INDEX_STORAGE_KEY = "sprout:offline-pack:v1";
const PLAYED_STORAGE_KEY = "sprout:offline-played:v1";
const MAX_PLAYED_IDS = 500;
const CORE_MANIFEST_PATHS = new Set(["feed.json", "graph.json", "bites.json"]);

export interface OfflineEntryRecord {
  key: string;
  label: string;
  path: string;
  bytes: number;
  clipId?: string;
  lastAccessedAt: number;
  storedAt: number;
}

export interface OfflineClipRecord {
  label: string;
  clipId: string;
  lane: LaneType;
  title: string;
  bytes: number;
  paths: string[];
  lastAccessedAt: number;
  storedAt: number;
}

interface OfflineIndex {
  version: 1;
  entries: Record<string, OfflineEntryRecord>;
  clips: Record<string, OfflineClipRecord>;
}

export interface OfflinePackSummary {
  supported: boolean;
  clipCount: number;
  totalBytes: number;
  maxBytes: number;
  clips: readonly OfflineClipRecord[];
}

export interface OfflinePackProgress {
  phase: "manifests" | "downloading" | "done" | "cancelled";
  completedClips: number;
  totalClips: number;
  bytesDownloaded: number;
  totalStoredBytes: number;
  activeClipTitle?: string;
}

export interface SaveOfflinePackResult {
  savedClipIds: string[];
  skippedClipIds: string[];
  bytesDownloaded: number;
  summary: OfflinePackSummary;
}

export interface OfflinePackEnv {
  caches?: CacheStorage | null;
  storage?: Storage | null;
  maxBytes?: number;
  now?: () => number;
}

const libraryLabels = new Map<string, string>();
const listeners = new Set<() => void>();
let fallbackIndex: OfflineIndex | null = null;
let fallbackPlayed: string[] | null = null;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isValidOfflineLabel(label: unknown): label is string {
  if (typeof label !== "string") return false;
  const trimmed = label.trim();
  if (
    !trimmed ||
    trimmed.length > 120 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("..") ||
    trimmed.includes("://") ||
    hasControlChar(trimmed)
  ) {
    return false;
  }
  return true;
}

export function isValidOfflinePath(memberPath: unknown): memberPath is string {
  if (!isSafeFridgeMemberPath(memberPath)) return false;
  const trimmed = memberPath.trim();
  return !trimmed.includes("?") && !trimmed.includes("#") && !trimmed.includes("://");
}

/**
 * Builds a deterministic synthetic cache key strictly from a logical MediaRef.
 * Never embeds signed Fridge ticket URLs, query parameters, or auth tokens.
 */
export function offlineCacheKey(ref: MediaRef): string {
  const label = ref.label.trim();
  const path = ref.path.trim();
  if (!isValidOfflineLabel(label)) {
    throw new Error(`Invalid offline MediaRef label: ${ref.label}`);
  }
  if (!isValidOfflinePath(path)) {
    throw new Error(`Invalid offline MediaRef path: ${ref.path}`);
  }
  const encodedPath = path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${OFFLINE_KEY_ORIGIN}/${encodeURIComponent(label)}/${encodedPath}`;
}

export function isLogicalOfflineKey(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.origin !== OFFLINE_KEY_ORIGIN) return false;
    if (parsed.search || parsed.hash || parsed.username || parsed.password) return false;
    if (parsed.pathname.includes("/fridge/c/")) return false;
    const segments = parsed.pathname.split("/").filter(Boolean);
    return segments.length >= 2;
  } catch {
    return false;
  }
}

export function registerOfflineLibrary(libraryId: string, label: string): void {
  if (!libraryId || !isValidOfflineLabel(label)) return;
  libraryLabels.set(libraryId, label.trim());
}

export function labelForOfflineLibrary(libraryId: string): string | undefined {
  return libraryLabels.get(libraryId);
}

export function clearOfflineLibraryRegistry(): void {
  libraryLabels.clear();
}

export function subscribeOfflinePack(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function resolveCaches(env?: OfflinePackEnv): CacheStorage | null {
  if (env && "caches" in env) return env.caches ?? null;
  if (typeof globalThis !== "undefined" && "caches" in globalThis && globalThis.caches) {
    return globalThis.caches;
  }
  return null;
}

function resolveStorage(env?: OfflinePackEnv): Storage | null {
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

function resolveNow(env?: OfflinePackEnv): number {
  return env?.now ? env.now() : Date.now();
}

function resolveMaxBytes(env?: OfflinePackEnv): number {
  return env?.maxBytes !== undefined && env.maxBytes > 0 ? env.maxBytes : MAX_OFFLINE_BYTES;
}

export function isOfflineStorageSupported(env?: OfflinePackEnv): boolean {
  return resolveCaches(env) !== null;
}

function emptyIndex(): OfflineIndex {
  return { version: 1, entries: {}, clips: {} };
}

function clipRecordKey(label: string, clipId: string): string {
  return `${label.trim()}/${clipId.trim()}`;
}

function loadIndex(env?: OfflinePackEnv): OfflineIndex {
  const storage = resolveStorage(env);
  if (!storage) {
    return fallbackIndex ?? emptyIndex();
  }
  try {
    const raw = storage.getItem(INDEX_STORAGE_KEY);
    if (!raw) return emptyIndex();
    const parsed: unknown = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      (parsed as { version?: unknown }).version !== 1 ||
      typeof (parsed as { entries?: unknown }).entries !== "object" ||
      typeof (parsed as { clips?: unknown }).clips !== "object"
    ) {
      return emptyIndex();
    }
    const entries: Record<string, OfflineEntryRecord> = {};
    for (const [key, value] of Object.entries((parsed as OfflineIndex).entries ?? {})) {
      if (
        isLogicalOfflineKey(key) &&
        value &&
        typeof value.label === "string" &&
        typeof value.path === "string" &&
        typeof value.bytes === "number" &&
        Number.isFinite(value.bytes) &&
        value.bytes >= 0
      ) {
        entries[key] = {
          key,
          label: value.label,
          path: value.path,
          bytes: value.bytes,
          ...(typeof value.clipId === "string" ? { clipId: value.clipId } : {}),
          lastAccessedAt: typeof value.lastAccessedAt === "number" ? value.lastAccessedAt : 0,
          storedAt: typeof value.storedAt === "number" ? value.storedAt : 0,
        };
      }
    }
    const clips: Record<string, OfflineClipRecord> = {};
    for (const [ck, value] of Object.entries((parsed as OfflineIndex).clips ?? {})) {
      if (
        value &&
        typeof value.label === "string" &&
        typeof value.clipId === "string" &&
        (value.lane === "cantonese" || value.lane === "mandarin") &&
        typeof value.title === "string" &&
        typeof value.bytes === "number" &&
        Array.isArray(value.paths)
      ) {
        clips[ck] = {
          label: value.label,
          clipId: value.clipId,
          lane: value.lane,
          title: value.title,
          bytes: value.bytes,
          paths: value.paths.filter((p): p is string => typeof p === "string"),
          lastAccessedAt: typeof value.lastAccessedAt === "number" ? value.lastAccessedAt : 0,
          storedAt: typeof value.storedAt === "number" ? value.storedAt : 0,
        };
      }
    }
    return { version: 1, entries, clips };
  } catch {
    return emptyIndex();
  }
}

function saveIndex(index: OfflineIndex, env?: OfflinePackEnv): void {
  const storage = resolveStorage(env);
  if (!storage) {
    fallbackIndex = index;
    return;
  }
  try {
    storage.setItem(INDEX_STORAGE_KEY, JSON.stringify(index));
  } catch {
    fallbackIndex = index;
  }
}

function indexTotalBytes(index: OfflineIndex): number {
  let total = 0;
  for (const entry of Object.values(index.entries)) {
    total += entry.bytes;
  }
  return total;
}

export function getOfflineSummary(env?: OfflinePackEnv): OfflinePackSummary {
  const index = loadIndex(env);
  const clips = Object.values(index.clips).sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
  return {
    supported: isOfflineStorageSupported(env),
    clipCount: clips.length,
    totalBytes: indexTotalBytes(index),
    maxBytes: resolveMaxBytes(env),
    clips,
  };
}

export function isClipOffline(label: string, clipId: string, env?: OfflinePackEnv): boolean {
  if (!isValidOfflineLabel(label) || !clipId) return false;
  const index = loadIndex(env);
  const record = index.clips[clipRecordKey(label, clipId)];
  if (!record || record.paths.length === 0) return false;
  return record.paths.every((path) => {
    try {
      return Boolean(index.entries[offlineCacheKey({ label, path })]);
    } catch {
      return false;
    }
  });
}

export function isRefOffline(ref: MediaRef, env?: OfflinePackEnv): boolean {
  try {
    const key = offlineCacheKey(ref);
    const index = loadIndex(env);
    return Boolean(index.entries[key]);
  } catch {
    return false;
  }
}

export function markClipPlayed(clipId: string, env?: OfflinePackEnv): void {
  if (!clipId) return;
  const storage = resolveStorage(env);
  const list = [...getPlayedClipIds(env)].filter((id) => id !== clipId);
  list.push(clipId);
  const trimmed = list.slice(-MAX_PLAYED_IDS);
  if (!storage) {
    fallbackPlayed = trimmed;
    return;
  }
  try {
    storage.setItem(PLAYED_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    fallbackPlayed = trimmed;
  }
}

export function getPlayedClipIds(env?: OfflinePackEnv): ReadonlySet<string> {
  const storage = resolveStorage(env);
  if (!storage) return new Set(fallbackPlayed ?? []);
  try {
    const raw = storage.getItem(PLAYED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0));
  } catch {
    return new Set();
  }
}

export function clearPlayedClips(env?: OfflinePackEnv): void {
  fallbackPlayed = null;
  const storage = resolveStorage(env);
  if (storage) {
    try {
      storage.removeItem(PLAYED_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  }
}

async function evictToFit(
  cache: Cache,
  index: OfflineIndex,
  incomingBytes: number,
  maxBytes: number,
  protectedClipId?: string,
  protectedKey?: string,
): Promise<string[]> {
  const evictedClipIds: string[] = [];
  const replacingBytes = protectedKey && index.entries[protectedKey] ? index.entries[protectedKey].bytes : 0;
  let currentBytes = indexTotalBytes(index) - replacingBytes;

  if (currentBytes + incomingBytes <= maxBytes) return evictedClipIds;

  // Phase 1: Evict least-recently-used whole clips first so no clip is left half-cached.
  const lruClips = Object.entries(index.clips)
    .filter(([, clip]) => clip.clipId !== protectedClipId)
    .sort((a, b) => a[1].lastAccessedAt - b[1].lastAccessedAt || a[1].storedAt - b[1].storedAt);

  for (const [ck, clip] of lruClips) {
    if (currentBytes + incomingBytes <= maxBytes) break;
    for (const path of clip.paths) {
      let key: string;
      try {
        key = offlineCacheKey({ label: clip.label, path });
      } catch {
        continue;
      }
      const entry = index.entries[key];
      if (entry) {
        currentBytes -= entry.bytes;
        delete index.entries[key];
      }
      await cache.delete(key).catch(() => false);
    }
    delete index.clips[ck];
    evictedClipIds.push(clip.clipId);
  }

  // Phase 2: If still above cap, evict non-clip entries (non-manifests before core manifests).
  if (currentBytes + incomingBytes > maxBytes) {
    const lruEntries = Object.values(index.entries)
      .filter((entry) => entry.key !== protectedKey && entry.clipId !== protectedClipId)
      .sort((a, b) => {
        const aManifest = CORE_MANIFEST_PATHS.has(a.path) ? 1 : 0;
        const bManifest = CORE_MANIFEST_PATHS.has(b.path) ? 1 : 0;
        if (aManifest !== bManifest) return aManifest - bManifest;
        return a.lastAccessedAt - b.lastAccessedAt || a.storedAt - b.storedAt;
      });
    for (const entry of lruEntries) {
      if (currentBytes + incomingBytes <= maxBytes) break;
      currentBytes -= entry.bytes;
      delete index.entries[entry.key];
      await cache.delete(entry.key).catch(() => false);
    }
  }

  return evictedClipIds;
}

async function blobToBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read blob"));
    reader.readAsArrayBuffer(blob);
  });
}

export async function putOfflineBlob(
  ref: MediaRef,
  blob: Blob,
  options?: { clipId?: string; contentType?: string; env?: OfflinePackEnv },
): Promise<{ stored: boolean; bytes: number; evictedClipIds: string[] }> {
  const bytes = await blobToBytes(blob);
  return putOfflineBytes(ref, bytes, {
    clipId: options?.clipId,
    contentType: options?.contentType || blob.type || "application/octet-stream",
    env: options?.env,
  });
}

export async function putOfflineBytes(
  ref: MediaRef,
  data: Uint8Array,
  options?: { clipId?: string; contentType?: string; env?: OfflinePackEnv },
): Promise<{ stored: boolean; bytes: number; evictedClipIds: string[] }> {
  const cachesApi = resolveCaches(options?.env);
  if (!cachesApi) return { stored: false, bytes: 0, evictedClipIds: [] };

  const key = offlineCacheKey(ref);
  const maxBytes = resolveMaxBytes(options?.env);
  const bytes = data.byteLength;
  if (bytes > maxBytes) {
    return { stored: false, bytes, evictedClipIds: [] };
  }

  const cache = await cachesApi.open(OFFLINE_CACHE_NAME);
  const index = loadIndex(options?.env);
  const evictedClipIds = await evictToFit(cache, index, bytes, maxBytes, options?.clipId, key);

  const replacingBytes = index.entries[key]?.bytes ?? 0;
  if (indexTotalBytes(index) - replacingBytes + bytes > maxBytes) {
    return { stored: false, bytes, evictedClipIds };
  }

  const contentType = options?.contentType || "application/octet-stream";
  const body = data.slice().buffer;
  const response = new Response(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(bytes),
    },
  });
  await cache.put(key, response);

  const now = resolveNow(options?.env);
  index.entries[key] = {
    key,
    label: ref.label.trim(),
    path: ref.path.trim(),
    bytes,
    ...(options?.clipId ? { clipId: options.clipId } : {}),
    lastAccessedAt: now,
    storedAt: now,
  };
  saveIndex(index, options?.env);
  notifyListeners();
  return { stored: true, bytes, evictedClipIds };
}

export async function putOfflineJson(
  ref: MediaRef,
  data: unknown,
  options?: { clipId?: string; env?: OfflinePackEnv },
): Promise<{ stored: boolean; bytes: number; evictedClipIds: string[] }> {
  const encoded = new TextEncoder().encode(JSON.stringify(data));
  return putOfflineBytes(ref, encoded, {
    clipId: options?.clipId,
    contentType: "application/json",
    env: options?.env,
  });
}

function touchEntry(index: OfflineIndex, key: string, now: number): void {
  const entry = index.entries[key];
  if (!entry) return;
  entry.lastAccessedAt = now;
  if (entry.clipId) {
    const clip = index.clips[clipRecordKey(entry.label, entry.clipId)];
    if (clip) clip.lastAccessedAt = now;
  }
}

export async function readOfflineResponse(ref: MediaRef, env?: OfflinePackEnv): Promise<Response | null> {
  const cachesApi = resolveCaches(env);
  if (!cachesApi) return null;
  let key: string;
  try {
    key = offlineCacheKey(ref);
  } catch {
    return null;
  }
  try {
    const cache = await cachesApi.open(OFFLINE_CACHE_NAME);
    const matched = await cache.match(key);
    const index = loadIndex(env);
    if (!matched) {
      if (index.entries[key]) {
        delete index.entries[key];
        saveIndex(index, env);
      }
      return null;
    }
    touchEntry(index, key, resolveNow(env));
    saveIndex(index, env);
    return matched;
  } catch {
    return null;
  }
}

export async function readOfflineBlob(ref: MediaRef, env?: OfflinePackEnv): Promise<Blob | null> {
  const response = await readOfflineResponse(ref, env);
  if (!response) return null;
  try {
    return await response.blob();
  } catch {
    return null;
  }
}

export async function readOfflineArrayBuffer(ref: MediaRef, env?: OfflinePackEnv): Promise<ArrayBuffer | null> {
  const response = await readOfflineResponse(ref, env);
  if (!response) return null;
  try {
    return await response.arrayBuffer();
  } catch {
    return null;
  }
}

export async function readOfflineJson<T>(ref: MediaRef, env?: OfflinePackEnv): Promise<T | null> {
  const response = await readOfflineResponse(ref, env);
  if (!response) return null;
  try {
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

export async function clearOfflinePack(env?: OfflinePackEnv): Promise<void> {
  const cachesApi = resolveCaches(env);
  if (cachesApi) {
    await cachesApi.delete(OFFLINE_CACHE_NAME).catch(() => false);
  }
  fallbackIndex = null;
  const storage = resolveStorage(env);
  if (storage) {
    try {
      storage.removeItem(INDEX_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  }
  notifyListeners();
}

export function selectClipsForOfflinePack(
  cards: readonly FeedCard[],
  options: {
    label: string;
    count?: number;
    playedIds?: ReadonlySet<string>;
    env?: OfflinePackEnv;
  },
): FeedCard[] {
  const count = Math.max(1, options.count ?? DEFAULT_OFFLINE_CLIP_COUNT);
  const played = options.playedIds ?? getPlayedClipIds(options.env);
  const unsaved = cards.filter((card) => !isClipOffline(options.label, card.clipId, options.env));
  const unplayed = unsaved.filter((card) => !played.has(card.clipId));
  if (unplayed.length >= count) return unplayed.slice(0, count);
  const playedFallback = unsaved.filter((card) => played.has(card.clipId));
  return [...unplayed, ...playedFallback].slice(0, count);
}

export interface SaveOfflineClipsOptions {
  libraryId: string;
  label: string;
  cards: readonly FeedCard[];
  prefetchedFeed?: FeedManifest;
  count?: number;
  playedIds?: ReadonlySet<string>;
  fetchJson: <T>(libraryId: string, path: string, signal?: AbortSignal) => Promise<T>;
  fetchOptionalJson: (libraryId: string, path: string, signal?: AbortSignal) => Promise<unknown>;
  fetchBlob: (libraryId: string, path: string, signal: AbortSignal) => Promise<Blob>;
  onProgress?: (progress: OfflinePackProgress) => void;
  signal?: AbortSignal;
  env?: OfflinePackEnv;
}

export async function saveOfflineClips(options: SaveOfflineClipsOptions): Promise<SaveOfflinePackResult> {
  const { libraryId, label, cards, prefetchedFeed, fetchJson, fetchOptionalJson, fetchBlob, onProgress, signal, env } = options;
  if (!isOfflineStorageSupported(env)) {
    throw new Error("Offline storage is unavailable in this browser.");
  }
  registerOfflineLibrary(libraryId, label);

  const selected = selectClipsForOfflinePack(cards, {
    label,
    count: options.count ?? DEFAULT_OFFLINE_CLIP_COUNT,
    playedIds: options.playedIds,
    env,
  });
  const totalClips = selected.length;
  let bytesDownloaded = 0;

  const emit = (phase: OfflinePackProgress["phase"], completedClips: number, activeClipTitle?: string) => {
    onProgress?.({
      phase,
      completedClips,
      totalClips,
      bytesDownloaded,
      totalStoredBytes: getOfflineSummary(env).totalBytes,
      activeClipTitle,
    });
  };

  emit("manifests", 0);

  // Cache feed.json, graph.json, bites.json keyed strictly by logical MediaRef.
  const manifestTasks: { path: string; optional: boolean; validate: (data: unknown) => boolean }[] = [
    { path: "feed.json", optional: false, validate: (data) => FeedManifest.safeParse(data).success },
    { path: "graph.json", optional: true, validate: (data) => LearningGraph.safeParse(data).success },
    { path: "bites.json", optional: true, validate: (data) => BitesManifest.safeParse(data).success },
  ];

  for (const task of manifestTasks) {
    if (signal?.aborted) {
      emit("cancelled", 0);
      throw new DOMException("Aborted", "AbortError");
    }
    try {
      const payload =
        task.path === "feed.json" && prefetchedFeed
          ? prefetchedFeed
          : task.optional
            ? await fetchOptionalJson(libraryId, task.path, signal)
            : await fetchJson<unknown>(libraryId, task.path, signal);
      if (payload !== null && task.validate(payload)) {
        const stored = await putOfflineJson({ label, path: task.path }, payload, { env });
        if (stored.stored) bytesDownloaded += stored.bytes;
      }
    } catch (err) {
      if (signal?.aborted) {
        emit("cancelled", 0);
        throw err;
      }
      if (!task.optional) throw err;
    }
  }

  const savedClipIds: string[] = [];
  const skippedClipIds: string[] = [];
  const abortController = new AbortController();
  const forwardAbort = () => abortController.abort();
  signal?.addEventListener("abort", forwardAbort, { once: true });

  try {
    for (let i = 0; i < selected.length; i += 1) {
      const card = selected[i];
      if (signal?.aborted) {
        emit("cancelled", savedClipIds.length, card.title);
        throw new DOMException("Aborted", "AbortError");
      }
      emit("downloading", savedClipIds.length, card.title);

      const rawClip = await fetchJson<unknown>(libraryId, card.clipPath, abortController.signal);
      const parsed = WatchClipV3.safeParse(rawClip);
      if (!parsed.success) {
        skippedClipIds.push(card.clipId);
        continue;
      }
      const clip = parsed.data;
      const lineAudioPaths = [...new Set(clip.lines.map((line) => line.audio.path))];

      // Download all files for the clip before committing the clip record.
      const videoBlob = await fetchBlob(libraryId, card.videoPath, abortController.signal);
      const audioBlobs: { path: string; blob: Blob }[] = [];
      for (const audioPath of lineAudioPaths) {
        if (signal?.aborted) {
          emit("cancelled", savedClipIds.length, card.title);
          throw new DOMException("Aborted", "AbortError");
        }
        const audioBlob = await fetchBlob(libraryId, audioPath, abortController.signal);
        audioBlobs.push({ path: audioPath, blob: audioBlob });
      }

      const clipJsonBytes = new TextEncoder().encode(JSON.stringify(clip));
      const totalClipBytes =
        clipJsonBytes.byteLength + videoBlob.size + audioBlobs.reduce((sum, item) => sum + item.blob.size, 0);
      const maxBytes = resolveMaxBytes(env);

      if (totalClipBytes > maxBytes) {
        skippedClipIds.push(card.clipId);
        continue;
      }

      const storedPaths: string[] = [];
      const clipJsonStored = await putOfflineBytes({ label, path: card.clipPath }, clipJsonBytes, {
        clipId: card.clipId,
        contentType: "application/json",
        env,
      });
      if (!clipJsonStored.stored) {
        skippedClipIds.push(card.clipId);
        continue;
      }
      storedPaths.push(card.clipPath);
      bytesDownloaded += clipJsonStored.bytes;

      const videoStored = await putOfflineBlob({ label, path: card.videoPath }, videoBlob, {
        clipId: card.clipId,
        contentType: videoBlob.type || "video/mp4",
        env,
      });
      if (!videoStored.stored) {
        await removePartialClip(label, storedPaths, env);
        skippedClipIds.push(card.clipId);
        continue;
      }
      storedPaths.push(card.videoPath);
      bytesDownloaded += videoStored.bytes;

      let audioFailed = false;
      for (const { path, blob } of audioBlobs) {
        const audioStored = await putOfflineBlob({ label, path }, blob, {
          clipId: card.clipId,
          contentType: blob.type || "audio/mp4",
          env,
        });
        if (!audioStored.stored) {
          audioFailed = true;
          break;
        }
        storedPaths.push(path);
        bytesDownloaded += audioStored.bytes;
      }

      if (audioFailed) {
        await removePartialClip(label, storedPaths, env);
        skippedClipIds.push(card.clipId);
        continue;
      }

      const now = resolveNow(env);
      const index = loadIndex(env);
      index.clips[clipRecordKey(label, card.clipId)] = {
        label,
        clipId: card.clipId,
        lane: card.lane,
        title: card.title,
        bytes: totalClipBytes,
        paths: storedPaths,
        lastAccessedAt: now,
        storedAt: now,
      };
      saveIndex(index, env);
      notifyListeners();

      savedClipIds.push(card.clipId);
      emit("downloading", savedClipIds.length, card.title);
    }
  } finally {
    signal?.removeEventListener("abort", forwardAbort);
  }

  emit("done", savedClipIds.length);
  return {
    savedClipIds,
    skippedClipIds,
    bytesDownloaded,
    summary: getOfflineSummary(env),
  };
}

async function removePartialClip(label: string, paths: readonly string[], env?: OfflinePackEnv): Promise<void> {
  const cachesApi = resolveCaches(env);
  const index = loadIndex(env);
  const cache = cachesApi ? await cachesApi.open(OFFLINE_CACHE_NAME) : null;
  for (const path of paths) {
    try {
      const key = offlineCacheKey({ label, path });
      delete index.entries[key];
      await cache?.delete(key).catch(() => false);
    } catch {
      // ignore invalid paths during cleanup
    }
  }
  saveIndex(index, env);
  notifyListeners();
}

export function formatOfflineBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb >= 0.1) return `${mb.toFixed(1)} MB`;
  const kb = Math.max(1, Math.round(bytes / 1024));
  return `${kb} KB`;
}
