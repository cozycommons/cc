import { lazy } from 'react';
import { isStyleLoadError, recoverChunkLoad } from './chunkRecovery.js';

// Longer than the longest wait before a reload. A page still here after this is not going away.
const RECOVERY_LIMIT_MS = 30_000;

const recovering = (importer, fullPage) => lazy(() => importer().catch(error => {
  if (!recoverChunkLoad(error, { fullPage })) throw error;
  // Keep the loading screen up until the page reloads, not an error that is about to go away. A reload that was called
  // off leaves the page here, so ask for the file once more before giving up. Vite would not ask for a stylesheet again.
  return new Promise((resolve, reject) => {
    setTimeout(() => (isStyleLoadError(error) ? reject(error) : importer().then(resolve, reject)), RECOVERY_LIMIT_MS);
  });
}));

// For a whole page, whose loading screen is all there is to see.
export const lazyWithRecovery = importer => recovering(importer, true);

// For a part of a page that works without it: a menu, a chart, a viewer.
export const lazyPartWithRecovery = importer => recovering(importer, false);
