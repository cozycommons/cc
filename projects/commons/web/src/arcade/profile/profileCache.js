import {optionalImport} from '../../optionalImport.js';

const DEFAULT_TTL_MS = 60_000;

const bucketsByFetch = new WeakMap();
const fallbackBuckets = new Map();
let profilePagePromise = null;

function bucketFor(fetchRef) {
  const store = (typeof fetchRef === 'function' || (typeof fetchRef === 'object' && fetchRef !== null))
    ? bucketsByFetch
    : fallbackBuckets;
  let bucket = store.get(fetchRef);
  if (!bucket) {
    bucket = { entries: new Map(), inflight: new Map() };
    store.set(fetchRef, bucket);
  }
  return bucket;
}

function userMap(map, userId, create = false) {
  let entries = map.get(userId);
  if (!entries && create) {
    entries = new Map();
    map.set(userId, entries);
  }
  return entries;
}

function writeEntry(bucket, userId, key, value, ttlMs) {
  userMap(bucket.entries, userId, true).set(key, {
    value,
    expiresAt: Date.now() + ttlMs,
  });
}

export function getCached(userId, key) {
  if (!userId) return undefined;
  const entries = userMap(bucketFor(globalThis.fetch).entries, userId);
  if (!entries) return undefined;
  const entry = entries.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    entries.delete(key);
    return undefined;
  }
  return entry.value;
}

export function setCached(userId, key, value, ttlMs = DEFAULT_TTL_MS) {
  if (!userId) return;
  const bucket = bucketFor(globalThis.fetch);
  userMap(bucket.inflight, userId)?.delete(key);
  writeEntry(bucket, userId, key, value, ttlMs);
}

export function isCompleteProfile(player) {
  return !(Array.isArray(player?.unavailable) && player.unavailable.length > 0);
}

export function fetchCached(userId, key, fetcher, ttlMs = DEFAULT_TTL_MS, shouldCache = null) {
  if (!userId) {
    try {
      return Promise.resolve(fetcher());
    } catch (error) {
      return Promise.reject(error);
    }
  }
  const cached = getCached(userId, key);
  if (cached !== undefined && (!shouldCache || shouldCache(cached))) return Promise.resolve(cached);

  const bucket = bucketFor(globalThis.fetch);
  const inflight = userMap(bucket.inflight, userId, true);
  if (inflight.has(key)) return inflight.get(key);

  let raw;
  try {
    raw = Promise.resolve(fetcher());
  } catch (error) {
    return Promise.reject(error);
  }

  const promise = raw.then(
    (value) => {
      if (inflight.get(key) === promise) {
        inflight.delete(key);
        if (value !== undefined && (!shouldCache || shouldCache(value))) {
          writeEntry(bucket, userId, key, value, ttlMs);
        }
      }
      return value;
    },
    (error) => {
      if (inflight.get(key) === promise) {
        inflight.delete(key);
      }
      throw error;
    },
  );
  inflight.set(key, promise);
  return promise;
}

export function prefetchCached(userId, key, fetcher, ttlMs = DEFAULT_TTL_MS, shouldCache = null) {
  if (!userId) return;
  fetchCached(userId, key, fetcher, ttlMs, shouldCache).catch(() => {});
}

export function invalidateUserCache(userId, prefix = '') {
  if (!userId) return;
  const bucket = bucketFor(globalThis.fetch);
  for (const map of [bucket.entries, bucket.inflight]) {
    const entries = map.get(userId);
    if (!entries) continue;
    if (!prefix) {
      map.delete(userId);
    } else {
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) entries.delete(key);
      }
    }
  }
}

export function prefetchProfilePage() {
  if (!profilePagePromise) {
    profilePagePromise = optionalImport(() => import('../ArcadeProfile.jsx')).catch(() => {
      profilePagePromise = null;
    });
  }
  return profilePagePromise;
}
