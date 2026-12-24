import { useEffect } from 'react';
import { fetchSidecarText, useVodMeta } from './useVodMeta.js';
import { SCREENING_PATH, parseScreening } from './screening.js';

export function LibraryProbe({ libraryId, ticket, onMeta }) {
  const meta = useVodMeta(libraryId, true, ticket, null);
  useEffect(() => {
    if (!meta.loading) onMeta(libraryId, meta);
  }, [libraryId, meta, onMeta]);
  return null;
}

export function CatalogLoader({ libraryId, members, onCatalog }) {
  useEffect(() => {
    const controller = new AbortController();
    fetchSidecarText(libraryId, SCREENING_PATH, controller.signal).then((text) => {
      if (!controller.signal.aborted) onCatalog(libraryId, text === null ? null : parseScreening(text, members));
    });
    return () => controller.abort();
  }, [libraryId, members, onCatalog]);
  return null;
}
