// Saves match results from a game page to the player's arcade profile. The save address sits beside this file,
// so the same import works on the API host and under a launch or share link.
const STORE = 'cozy-arcade-matches';
const MAX_WAITING = 20;
const REPLY_MS = 15_000;
const REFUSED = new Set([409, 413, 422]);
const RESULTS = new URL('matches', import.meta.url).href;

function browserStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function accountOf(token) {
  try {
    const claims = token.split('.')[2].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(claims)).sub || '';
  } catch {
    return '';
  }
}

export function createMatches({ game, token = '', storage = browserStorage(), url = RESULTS, request = (...args) => fetch(...args) }) {
  const account = accountOf(token);
  const key = `${STORE}:${account}`;
  // What this page still has to send. The browser's storage only carries it to the next visit, and may be full.
  const unsent = {};
  const queues = {};
  const replies = {};

  const stored = () => {
    try {
      return JSON.parse(storage.getItem(key)) || {};
    } catch {
      return {};
    }
  };
  const store = (all) => {
    try {
      storage.setItem(key, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-MAX_WAITING))));
    } catch {
      return;
    }
  };
  const settled = (id, body) => {
    if (JSON.stringify(unsent[id] || body) !== JSON.stringify(body)) return;
    delete unsent[id];
    const { [id]: done, ...rest } = stored();
    if (done) store(rest);
  };

  // Resolves to the server's reply, to { refused } with its reason, or to null while the match still waits.
  async function send(id) {
    const body = unsent[id] || stored()[id];
    // An earlier save already carried these numbers.
    if (!body) return replies[id] || null;
    try {
      const reply = await request(`${url}/${id}`, {
        method: 'PUT',
        keepalive: true,
        headers: { 'content-type': 'application/json', 'x-profile-token': token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REPLY_MS),
      });
      if (!reply.ok && !REFUSED.has(reply.status)) return null;
      replies[id] = reply.ok ? await reply.json() : { refused: (await reply.json().catch(() => ({}))).detail || `status ${reply.status}` };
    } catch {
      return null;
    }
    if (replies[id].refused) console.warn(`Match not saved: ${replies[id].refused}`);
    settled(id, body);
    return replies[id];
  }
  // Asks at once when nothing is on its way: a page that closes may not get to a later turn.
  const queue = (id) => {
    const sent = queues[id] ? queues[id].then(() => send(id)) : send(id);
    queues[id] = sent;
    sent.then(() => { if (queues[id] === sent) delete queues[id]; });
    return sent;
  };

  return {
    signedIn: Boolean(account),
    // Sends results that did not reach the account last time.
    async flush() {
      for (const [id, body] of Object.entries(stored())) if (body?.game === game) await queue(id);
    },
    async history() {
      if (!account) return { recent: [], best_by_map: [] };
      const reply = await request(`${url}?game=${encodeURIComponent(game)}`, { headers: { 'x-profile-token': token } });
      if (!reply.ok) throw new Error(`matches ${reply.status}`);
      return reply.json();
    },
    // A page that comes back to a match it already saved passes the same id and start time.
    start({ mode, map, room, id = crypto.randomUUID(), started_at = new Date().toISOString() }) {
      let body = { game, mode, map, started_at, ...(room ? { room } : {}) };
      let ended = '';
      const save = (facts, at) => {
        body = { ...body, ...facts, ended_at: at, extras: { ...body.extras, ...facts.extras } };
        if (!account) return Promise.resolve(null);
        unsent[id] = body;
        store({ ...stored(), [id]: body });
        return queue(id);
      };
      return {
        id,
        // Saves the match so far, so a closed tab still counts.
        update: (facts = {}) => save(facts, new Date().toISOString()),
        // Call again if better numbers arrive. The match keeps its first end time.
        end(facts = {}) {
          ended ||= new Date().toISOString();
          return save(facts, ended);
        },
      };
    },
  };
}
