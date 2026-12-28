import { isStyleLoadError } from './chunkRecovery.js';

// One import per chunk, used by both a preload and the lazy component. A failed load is forgotten so that the next
// attempt can retry, except for a missing stylesheet: Vite asks for one only once per document, so another import
// would succeed without it and show the page unstyled.
export function sharedImport(importer) {
  let pending = null;
  return () => {
    pending ??= importer().catch(error => {
      if (!isStyleLoadError(error)) pending = null;
      throw error;
    });
    return pending;
  };
}
