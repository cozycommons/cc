import {useEffect, useState} from 'react';
import {getUrl} from '../api';
import {fetchThroughRestart} from './fetchThroughRestart';
import {playerAssetUrl} from './playerOrigin';

const FRESH_MS = 30_000;
let prefetched = null;

async function fetchGuestCatalog() {
  const response = await fetchThroughRestart(getUrl().replace(/\/$/, '') + '/arcade/guest/catalog', {method: 'GET', headers: {}});
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(typeof data.detail === 'string' ? data.detail : 'Arcade could not complete the request.');
  }
  return response.json();
}

function fresh() {
  return prefetched && Date.now() - prefetched.startedAt <= FRESH_MS ? prefetched.catalog : null;
}

export function prefetchGuestCatalog() {
  if (fresh()) return;
  const catalog = fetchGuestCatalog();
  catalog.catch(() => {});
  prefetched = {startedAt: Date.now(), catalog};
}

export function takeGuestCatalog() {
  const catalog = fresh() ?? fetchGuestCatalog();
  prefetched = null;
  return catalog;
}

export function useArcadeCovers() {
  const [covers, setCovers] = useState({});
  useEffect(() => {
    let live = true;
    takeGuestCatalog().then(catalog => {if (live) setCovers(catalog?.covers || {});}).catch(() => {});
    return () => {live = false;};
  }, []);
  return id => playerAssetUrl(covers[id]);
}
