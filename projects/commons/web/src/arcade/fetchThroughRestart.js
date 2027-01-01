export const RETRY_WAITS_MS = [1000, 2000, 4000, 8000];

export async function fetchThroughRestart(url, options = {}) {
  const waits = (options.method ?? 'GET') === 'GET' ? RETRY_WAITS_MS : [];
  for (const wait of waits) {
    try {
      return await fetch(url, options);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    await new Promise(resolve => {setTimeout(resolve, wait);});
  }
  return fetch(url, options);
}
