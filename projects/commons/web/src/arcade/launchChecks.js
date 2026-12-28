const PROBE_LIMIT_MS = 4000;

async function probe(url) {
  const began = performance.now();
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), PROBE_LIMIT_MS);
  try {
    const response = await fetch(url, {cache: 'no-store', credentials: 'omit', signal: stop.signal});
    const ms = Math.round(performance.now() - began);
    void response.body?.cancel().catch(() => {});
    return {ok: response.ok, status: response.status, ms};
  } catch {
    return {ok: false, status: null, ms: null};
  } finally {
    clearTimeout(timer);
  }
}

/** Asks the API and the game's page the plain way, while the screen still waits. `found` fills in as the answers come. */
export function startChecks(api, gameUrl, onRefused = () => {}) {
  const found = {api: null, game: null};
  void probe(api + '/health').then((answer) => { found.api = answer; });
  if (gameUrl) void probe(gameUrl).then((answer) => {
    found.game = answer;
    if (answer.status >= 400) onRefused(answer.status);
  });
  return found;
}

const seconds = (ms) => `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 0)} s`;

function answered(name, answer) {
  if (!answer) return `${name} not checked`;
  if (answer.ok) return `${name} answers in ${seconds(answer.ms)}`;
  return answer.status ? `${name} says ${answer.status}` : `${name} does not answer`;
}

/** What a grown-up can read off a photo of the failure screen. */
export function describeLaunch({signedIn, sessionMs, htmlMs, waitedMs, checks, cover, retries, error}) {
  return [
    [
      signedIn === undefined ? 'Sign-in not ready' : signedIn ? 'Signed in' : 'Signed out',
      sessionMs === null ? `no ticket after ${seconds(waitedMs)}` : `ticket in ${seconds(sessionMs)}`,
      sessionMs !== null && (htmlMs === null ? `no game page after ${seconds(waitedMs)}` : `game page in ${seconds(htmlMs)}`),
    ],
    checks && [answered('Server', checks.api), answered('game page', checks.game)],
    [error, cover === 'missing' && 'picture missing', `try ${retries + 1}`],
  ].map((line) => line && line.filter(Boolean).join(' · ')).filter(Boolean);
}

/** Whether the picture on the loading screen ever came. A game without one shows a drawing. */
export function coverState(root = document) {
  const picture = root.querySelector('.cozy-load-lit');
  if (!picture) return undefined;
  return picture.tagName !== 'IMG' ? 'drawn' : picture.complete && picture.naturalWidth ? 'shown' : 'missing';
}
