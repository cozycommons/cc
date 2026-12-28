import { useEffect } from 'react';
import { fetchSidecarText, registerMetaCacheCleaner, useVodMeta } from './useVodMeta.js';
import { SCREENING_PATH, parseScreening } from './screening.js';

const catalogCache = new Map();

export function clearCatalogCache() {
  catalogCache.clear();
}

registerMetaCacheCleaner(clearCatalogCache);

export function LibraryProbe({ libraryId, ticket, onMeta, priority = false }) {
  const meta = useVodMeta(libraryId, true, ticket, null, priority);
  useEffect(() => {
    if (!meta.loading) onMeta(libraryId, meta);
  }, [libraryId, meta, onMeta]);
  return null;
}

export function CatalogLoader({ libraryId, members, onCatalog }) {
  useEffect(() => {
    const cached = catalogCache.get(libraryId);
    if (cached) {
      onCatalog(libraryId, cached.entries);
      return undefined;
    }
    const controller = new AbortController();
    fetchSidecarText(libraryId, SCREENING_PATH, controller.signal).then((text) => {
      if (controller.signal.aborted) return;
      const entries = text === null ? null : parseScreening(text, members);
      if (entries !== null) catalogCache.set(libraryId, { entries });
      onCatalog(libraryId, entries);
    });
    return () => controller.abort();
  }, [libraryId, members, onCatalog]);
  return null;
}
