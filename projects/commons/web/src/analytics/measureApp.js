// Counts visits, load time and page problems for a Cozy App on its own host, in our own `/admin`.
// Nothing here may affect the page: every failure is dropped.
import { faultOf, scrub } from '../perf/forensics.js';
import { eventFor } from './visit.js';

const EVENTS_URL = 'https://api.cozycommons.dev/track/events';
const ACTIVE_EVERY = 5 * 60 * 1000;
const MOST_PROBLEMS = 3;

const visible = () => document.visibilityState !== 'hidden';

/** Where in our own code it broke, such as `/assets/FishApp-D4bqJAoE.js:1:204`. */
function placeOf(stack) {
  const at = String(stack || '').split(window.location.origin)[1]?.match(/^\/[\w./-]+(?::\d+){0,2}/)?.[0];
  return at && scrub(at, 160);
}

export function measureApp(project, { host = `${project}.cozycommons.dev` } = {}) {
  // A local build, a test or a preview is not a visit.
  if (window.location.hostname !== host) return { viewed() {} };

  async function send(eventType, name, metadata) {
    try {
      const event = await eventFor({ project, eventType, eventName: `${project}.${name}`, metadata });
      await fetch(EVENTS_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event),
        credentials: 'omit', keepalive: true, signal: AbortSignal.timeout(5000) });
    } catch { /* Telemetry must not affect the page. */ }
  }

  const told = new Set();
  function problem(error, stack = error?.stack) {
    if (error?.name === 'AbortError' || /-extension:\/\//.test(stack || '')) return;
    const text = faultOf(error instanceof Object ? error : { message: String(error) });
    if (told.has(text) || told.size >= MOST_PROBLEMS) return;
    told.add(text);
    const where = placeOf(stack);
    void send('action', 'page_error', where ? { error: text, where } : { error: text });
  }
  window.addEventListener('error', ({ error, message, filename, lineno, colno }) => {
    // Scripts that an extension or the browser adds are not ours to fix. Theirs carry no error, or another address.
    if (filename ? !filename.startsWith(`${window.location.origin}/`) : !error) return;
    if (message.startsWith('ResizeObserver loop')) return;
    problem(error || { message }, error?.stack || `${filename}:${lineno}:${colno}`);
  });
  window.addEventListener('unhandledrejection', ({ reason }) => problem(reason));

  const active = () => { if (visible()) void send('activity', 'activity'); };
  setInterval(active, ACTIVE_EVERY);
  document.addEventListener('visibilitychange', active);

  // The page is ready when its heading shows. A tab opened in the background would only time the wait.
  if (visible()) {
    const ready = () => {
      if (!document.querySelector('h1')) return;
      stop();
      if (visible()) void send('action', 'page_loaded', { load_ms: Math.round(performance.now() / 100) * 100 });
    };
    const watcher = new MutationObserver(ready);
    const stop = () => { watcher.disconnect(); document.removeEventListener('visibilitychange', stop); };
    document.addEventListener('visibilitychange', stop);
    watcher.observe(document.documentElement, { childList: true, subtree: true });
  }

  let last;
  return {
    viewed(navigation) {
      if (navigation === last) return;
      last = navigation;
      void send('pageview', 'page_viewed');
    },
  };
}
