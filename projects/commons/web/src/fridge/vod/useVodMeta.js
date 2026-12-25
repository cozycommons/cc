import { useEffect, useState } from 'react';
import { commonsRequest } from '../../components/commonsIdentity.js';
import { mediaKind, memberUrl } from '../fridgeContent.js';
import { parseVodManifest, resolvePosterPath } from './vodManifest.js';

const MAX_CONCURRENT = 6;
const SIDECAR_RETRY_MS = 2000;
const SIDECAR_MAX_RETRIES = 15;
const POSTER_POLL_MS = 5000;
const POSTER_MAX_POLLS = 12;

const metaCache = new Map();
const pendingLoads = new Map();
const subscribers = new Map();
const cacheCleaners = new Set();
let activeCount = 0;
let cacheGeneration = 0;
const priorityQueue = [];
const queue = [];

export function registerMetaCacheCleaner(cleaner) {
  if (typeof cleaner === 'function') cacheCleaners.add(cleaner);
}

export function clearVodMetaCache() {
  cacheGeneration += 1;
  metaCache.clear();
  pendingLoads.clear();
  subscribers.clear();
  priorityQueue.length = 0;
  queue.length = 0;
  activeCount = 0;
  for (const cleaner of cacheCleaners) cleaner();
}

function notify(libraryId, value) {
  const subs = subscribers.get(libraryId);
  if (!subs) return;
  for (const listener of subs) listener(value);
}

function enqueue(fn, priority = false) {
  return new Promise((resolve, reject) => {
    const run = async () => {
      activeCount += 1;
      try {
        resolve(await fn());
      } catch (err) {
        reject(err);
      } finally {
        activeCount -= 1;
        const next = priorityQueue.shift() || queue.shift();
        if (next) next();
      }
    };
    if (activeCount < MAX_CONCURRENT) run();
    else if (priority) priorityQueue.push(run);
    else queue.push(run);
  });
}

function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

export async function fetchSidecarText(libraryId, path, signal) {
  for (let attempt = 0; attempt <= SIDECAR_MAX_RETRIES; attempt += 1) {
    if (signal?.aborted) return null;
    try {
      const res = await commonsRequest(
        `/fridge/library/${encodeURIComponent(libraryId)}/sidecar?path=${encodeURIComponent(path)}`,
      );
      return typeof res?.text === 'string' ? res.text : null;
    } catch (err) {
      if (err?.code === 'thawing' && attempt < SIDECAR_MAX_RETRIES) {
        await delay(SIDECAR_RETRY_MS, signal);
        continue;
      }
      return null;
    }
  }
  return null;
}

async function resolveHotPosterUrl(libraryId, members, posterPath, ticket, signal, onUpdate) {
  let current = members.find((m) => m.path === posterPath);
  if (!current || mediaKind(current.content_type) !== 'image') return null;

  if (current.state === 'cold') {
    try {
      await commonsRequest(`/fridge/library/${encodeURIComponent(libraryId)}/warm`, {
        method: 'POST',
        body: { paths: [posterPath] },
      });
    } catch {
      return null;
    }
  }

  for (let poll = 0; poll <= POSTER_MAX_POLLS; poll += 1) {
    if (signal?.aborted) return null;
    if (current.state === 'hot') {
      try {
        const base = await ticket(libraryId);
        const url = memberUrl(base, posterPath);
        if (url && onUpdate) onUpdate(url);
        return url;
      } catch {
        return null;
      }
    }
    if (poll === POSTER_MAX_POLLS) return null;
    await delay(POSTER_POLL_MS, signal);
    if (signal?.aborted) return null;
    try {
      const refreshed = await commonsRequest(`/fridge/library/${encodeURIComponent(libraryId)}/members`);
      const nextMember = (refreshed?.members || []).find((m) => m.path === posterPath);
      if (!nextMember) return null;
      current = nextMember;
    } catch {
      return null;
    }
  }
  return null;
}

export function useVodMeta(libraryId, enabled, ticket, elementRef, priority = false) {
  const [visible, setVisible] = useState(() => !enabled || typeof window === 'undefined' || typeof window.IntersectionObserver !== 'function');
  const [state, setState] = useState(() => {
    const cached = libraryId ? metaCache.get(libraryId) : null;
    return cached || { loading: Boolean(enabled), members: null, manifest: null, posterPath: null, posterUrl: null };
  });

  useEffect(() => {
    if (!enabled || visible) return undefined;
    const node = elementRef?.current;
    if (!node || typeof window.IntersectionObserver !== 'function') {
      setVisible(true);
      return undefined;
    }
    const observer = new window.IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: '200px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, visible, elementRef]);

  useEffect(() => {
    if (!enabled || !visible || !libraryId) return undefined;
    const cached = metaCache.get(libraryId);
    if (cached) {
      setState(cached);
      return undefined;
    }

    let subs = subscribers.get(libraryId);
    if (!subs) {
      subs = new Set();
      subscribers.set(libraryId, subs);
    }
    const listener = (nextValue) => setState(nextValue);
    subs.add(listener);

    if (!pendingLoads.has(libraryId)) {
      const gen = cacheGeneration;
      const promise = enqueue(async () => {
        try {
          const page = await commonsRequest(`/fridge/library/${encodeURIComponent(libraryId)}/members`);
          if (gen !== cacheGeneration) return null;
          const members = page?.members || [];
          let manifest = null;
          if (members.some((m) => m.path === 'vod.json')) {
            const text = await fetchSidecarText(libraryId, 'vod.json');
            if (gen !== cacheGeneration) return null;
            if (text) manifest = parseVodManifest(text, members);
          }
          const posterPath = resolvePosterPath(members, manifest);
          const partial = { loading: false, members, manifest, posterPath, posterUrl: null };
          metaCache.set(libraryId, partial);
          notify(libraryId, partial);

          if (posterPath) {
            const posterUrl = await resolveHotPosterUrl(libraryId, members, posterPath, ticket);
            if (gen !== cacheGeneration) return null;
            if (posterUrl) {
              const complete = { ...partial, posterUrl };
              metaCache.set(libraryId, complete);
              notify(libraryId, complete);
              return complete;
            }
          }
          return partial;
        } catch {
          if (gen !== cacheGeneration) return null;
          const fallback = { loading: false, members: null, manifest: null, posterPath: null, posterUrl: null };
          notify(libraryId, fallback);
          return fallback;
        }
      }, priority).finally(() => {
        if (gen === cacheGeneration) pendingLoads.delete(libraryId);
      });
      pendingLoads.set(libraryId, promise);
    }

    return () => {
      const currentSubs = subscribers.get(libraryId);
      if (currentSubs) {
        currentSubs.delete(listener);
        if (currentSubs.size === 0) subscribers.delete(libraryId);
      }
    };
  }, [enabled, visible, libraryId, ticket, priority]);

  return state;
}
