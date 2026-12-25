import {useCallback, useEffect, useState} from 'react';
import {getUrl} from '../api';
import {fetchThroughRestart} from './fetchThroughRestart';
import {playerAssetUrl} from './playerOrigin';

const CACHE_TTL_MS = 5 * 60_000;
const EMPTY_COVERS = {};
let cache = null;
let inflight = null;

async function fetchGuestCatalog() {
  const response = await fetchThroughRestart(getUrl().replace(/\/$/, '') + '/arcade/guest/catalog', {method: 'GET', headers: {}});
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(typeof data.detail === 'string' ? data.detail : 'Arcade could not complete the request.');
  }
  return response.json();
}

function getFreshCache(fetchRef) {
  if (cache && cache.fetchRef === fetchRef && Date.now() <= cache.expiresAt) {
    return cache.value;
  }
  return null;
}

function loadGuestCatalog() {
  const fetchRef = globalThis.fetch;
  const cached = getFreshCache(fetchRef);
  if (cached !== null) return Promise.resolve(cached);
  if (inflight && inflight.fetchRef === fetchRef) return inflight.promise;
  const promise = fetchGuestCatalog().then(
    (value) => {
      if (inflight?.promise === promise) inflight = null;
      cache = {fetchRef, expiresAt: Date.now() + CACHE_TTL_MS, value};
      return value;
    },
    (error) => {
      if (inflight?.promise === promise) inflight = null;
      throw error;
    },
  );
  inflight = {fetchRef, promise};
  return promise;
}

export function prefetchGuestCatalog() {
  loadGuestCatalog().catch(() => {});
}

export function takeGuestCatalog() {
  return loadGuestCatalog();
}

export function useArcadeCovers() {
  const [covers, setCovers] = useState(() => getFreshCache(globalThis.fetch)?.covers || EMPTY_COVERS);
  useEffect(() => {
    let live = true;
    takeGuestCatalog().then(catalog => {
      if (live) setCovers(catalog?.covers || EMPTY_COVERS);
    }).catch(() => {});
    return () => {live = false;};
  }, []);
  return useCallback(id => playerAssetUrl(covers[id]), [covers]);
}
