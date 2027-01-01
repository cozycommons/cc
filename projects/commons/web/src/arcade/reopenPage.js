const RESUME = 'cozy.kids.resume.v1';
const REOPENED = 'cozy.kids.reopened.v1';
const RESUME_LIMIT_MS = 2 * 60_000;
const BY_ITSELF_EVERY_MS = 5 * 60_000;

// Tests replace this: jsdom cannot load a page again.
export const page = {reload: () => window.location.reload()};

function read(key) {
  try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
}

function write(key, value) {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** Loads the page again and comes back to the game. False if it cannot, and then nothing happened. `leaving` runs just before. */
export function reopenPage(game, {who = null, retries = 0, byItself = false, leaving = () => {}} = {}) {
  // Without a network the page would be lost and not only the game.
  if (navigator.onLine === false) return false;
  if (byItself && Date.now() - (read(REOPENED) || 0) < BY_ITSELF_EVERY_MS) return false;
  if (!write(REOPENED, Date.now()) || !write(RESUME, {game, who, retries, at: Date.now()})) return false;
  leaving();
  page.reload();
  return true;
}

export function takeResume() {
  const held = read(RESUME);
  try { sessionStorage.removeItem(RESUME); } catch { /* A private window can refuse this. */ }
  return typeof held?.game === 'string' && Date.now() - held.at < RESUME_LIMIT_MS ? held : null;
}
