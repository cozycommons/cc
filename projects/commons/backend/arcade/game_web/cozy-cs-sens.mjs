// The player's mouse speed on the Counter-Strike scale: at 1.0, one raw mouse count turns the view 0.022 degrees.
// The game turns that into its own unit.
export const DEGREES_PER_COUNT = 0.022;
export const DEFAULT_CS = 1;
export const MIN_CS = 0.05;
export const MAX_CS = 10;

const STORE = 'cozy-cs-sens';

const numberOf = (value) => (typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN);

export function readCs(value) {
  const cs = numberOf(value);
  return cs >= MIN_CS && cs <= MAX_CS ? cs : null;
}

function browserStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function sentByLobby() {
  try {
    const { search, hash } = globalThis.location;
    return new URLSearchParams(search).get('cs_sens') ?? new URLSearchParams(hash.slice(1)).get('cs_sens');
  } catch {
    return null;
  }
}

// before: the setting this game saved until now, as { value, usual, scale }. A value equal to `usual`, the old default,
// is dropped. Any other is kept, and value * scale is its Counter-Strike number.
export function createCsSens({ game, sent = sentByLobby(), before = null, storage = browserStorage() }) {
  const key = `${STORE}:${game}`;
  let saved = {};
  try {
    saved = JSON.parse(storage.getItem(key)) || {};
  } catch { /* nothing saved, or a private window */ }
  let cs = readCs(saved.cs);
  let lobby = readCs(saved.lobby);

  const save = () => {
    try {
      storage.setItem(key, JSON.stringify({ cs, lobby }));
    } catch { /* it still counts for this visit */ }
  };
  const set = (value) => {
    const next = numberOf(value);
    if (Number.isFinite(next)) {
      cs = Math.min(MAX_CS, Math.max(MIN_CS, next));
      save();
    }
    return cs ?? DEFAULT_CS;
  };

  const old = numberOf(before?.value);
  if (cs === null && old > 0 && old !== before.usual) set(old * before.scale);
  const fresh = readCs(sent);
  if (fresh !== null && fresh !== lobby) {
    lobby = fresh;
    set(fresh);
  }

  return { get: () => cs ?? DEFAULT_CS, set };
}

// For an engine that takes whole counts: hands them over and keeps the fraction for the next move.
export function createCarry() {
  const rest = [0, 0];
  const whole = (axis, delta) => {
    if (!Number.isFinite(delta)) return 0;
    rest[axis] += delta;
    const count = Math.trunc(rest[axis]);
    rest[axis] -= count;
    return count || 0;
  };
  return { move: (dx, dy) => [whole(0, dx), whole(1, dy)], reset: () => rest.fill(0) };
}
