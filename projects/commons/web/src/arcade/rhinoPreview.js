// Only imported by the local Vite preview. A suspended webview can miss a socket event.
const key = 'cousin-game:preview' + (new URLSearchParams(location.search).get('scene') || '');
export function takeSnapshot() {
  try {
    const data = JSON.parse(sessionStorage.getItem(key));
    sessionStorage.removeItem(key);
    if (data && Date.now() - data.at < 30000) return data.snapshot;
  } catch {
    return undefined;
  }
}

export function watchPreview(game) {
  const files = [
    'CousinGame.jsx',
    'rhino.css',
    'rhino.js',
    'rhinoQuality.js',
    'rhinoBatches.js',
    'rhinoCamera.js',
    'rhinoControls.js',
    'rhinoLighting.js',
    'rhinoNature.js',
    'rhinoEffects.js',
    'rhinoTrail.js',
    'rhinoUnicorn.js',
    'rhinoChase.js',
    'rhinoChallenge.js',
    'rhinoStory.js',
    'rhinoMaze.js',
    'rhinoCinema.js',
    'rhinoExit.js',
    'rhinoZoo.js',
    'rhinoSound.js',
    'rhinoVoices.js',
    'rhinoRush.js',
    'rhinoHaunt.js',
    'rhinoManor.js',
    'rhinoPot.js',
    'rhinoKey.js',
    'rhinoStairs.js',
    'rhinoDragon.js',
    'rhinoCutout.js',
    'rhinoModels.js',
    'rhinoBram.js',
    'rhinoKito.js',
    'rhinoLyra.js',
    'rhinoTrain.js',
    'rhinoCrossing.js',

    'rhinoVehicle.js',
    'rhinoHighway.js',
    'RidgeRhythm.jsx',
  ];
  if (import.meta.url.includes('/expedition')) files.length = 1;
  let version,
    stopped = false,
    busy = false;
  async function check() {
    if (stopped || busy || document.hidden) return;
    busy = true;
    const current = game.current;
    try {
      const revisions = await Promise.all(
        files.map(async (file) => {
          const response = await fetch('/src/arcade/' + file, { method: 'HEAD', cache: 'no-store' });
          return response.ok && response.headers.get('etag');
        }),
      );
      if (stopped || current !== game.current || !revisions.every(Boolean)) return;
      const next = revisions.join();
      if (version && version !== next) {
        stopped = true;
        try {
          sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), snapshot: current.snapshot() }));
        } finally {
          window.location.reload();
        }
      }
      version = next;
    } catch {
      // Retry on the next tick when Vite is back.
    } finally {
      busy = false;
    }
  }
  check();
  const interval = setInterval(check, 3500);
  document.addEventListener('visibilitychange', check);
  return () => {
    stopped = true;
    clearInterval(interval);
    document.removeEventListener('visibilitychange', check);
  };
}
