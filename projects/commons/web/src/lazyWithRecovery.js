import { lazy } from 'react';
import { recoverChunkLoad } from './chunkRecovery.js';

// Longer than the longest wait before a reload. A page still here after this is not going away.
const RECOVERY_LIMIT_MS = 30_000;

export function lazyWithRecovery(importer) {
  return lazy(() => importer().catch(error => {
    if (!recoverChunkLoad(error)) throw error;
    // Keep the loading screen up until the page reloads, not an error that is about to go away.
    return new Promise((_, reject) => { setTimeout(() => reject(error), RECOVERY_LIMIT_MS); });
  }));
}
