import { legacy, scopedStorageKey } from './legacy.js';
import { appsSession, legacySession } from './identity.js';

export const COOKS_KEY = 'chefs.roast.cooks';
export const COOKS_KEPT = 10; // per oven setting: backend OvenHistory.cooks and chefs.store.LATEST

export const ovenKey = (fan) => (fan ? 'fan' : 'still');
export const equipmentOf = (fan) => `oven:${ovenKey(fan)}`;

export function load(key, fallback = null) {
  try { return JSON.parse(localStorage.getItem(scopedStorageKey(key))) ?? fallback; } catch { return fallback; }
}
export function save(key, value) {
  try { localStorage.setItem(scopedStorageKey(key), JSON.stringify(value)); } catch { /* private mode: this visit only */ }
}

const newId = () => crypto.randomUUID();

// The latest COOKS_KEPT cooks for each oven setting, oldest first. Cooks saved
// before accounts had no id; they get one here, once.
export function kept(cooks) {
  const latest = (fan) => cooks.filter((c) => c.form.fan === fan).sort((a, b) => a.startedAt - b.startedAt)
    .slice(-COOKS_KEPT);
  return [...latest(false), ...latest(true)].map((c) => (c.id ? c : { ...c, id: newId() }))
    .sort((a, b) => a.startedAt - b.startedAt);
}

// Keeps a finished cook here and returns it with its id.
export function keepCook(cook) {
  const saved = { ...cook, id: newId() };
  save(COOKS_KEY, kept([...load(COOKS_KEY, []), saved]));
  return saved;
}

async function request(path, { method = 'GET', body } = {}) {
  const response = await fetch(`/api/chefs${path}`, {
    method,
    headers: { 'X-Chefs-Account': appsSession() ?? '', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(typeof payload?.detail === 'string' ? payload.detail : 'Could not reach your saved cooks.');
  return payload;
}

const toServer = (c) => ({ id: c.id, technique: 'roast', equipment: equipmentOf(c.form.fan),
  started_at: new Date(c.startedAt).toISOString(), setup: c.form, readings: c.readings });
const fromServer = (c) => ({ id: c.id, form: c.setup, startedAt: Date.parse(c.started_at), readings: c.readings });

function savedCook(cook, legacyId = legacySession()) {
  const body = toServer(cook);
  return legacyId ? legacy('save', { userId: legacyId, cook: body }) : request(`/cooks/${cook.id}`, { method: 'PUT', body });
}

export const uploadCook = (cook) => savedCook(cook);

export const forgetCooks = (fan) => legacySession() ? legacy('forget', { userId: legacySession(), equipment: equipmentOf(fan) }) : request(`/cooks?equipment=${equipmentOf(fan)}`, { method: 'DELETE' });

// Merges this browser's cooks with the account's. Returns the oven settings
// whose cooks changed here, which need refitting.
export async function syncCooks() {
  const legacyId = legacySession();
  const local = kept(load(COOKS_KEY, []));
  save(COOKS_KEY, local); // ids for older cooks, before any upload names them
  const remote = (await Promise.all([false, true].map((fan) => legacyId ? legacy('list', { userId: legacyId, equipment: equipmentOf(fan) }) : request(`/cooks?equipment=${equipmentOf(fan)}`))))
    .flat().map(fromServer);
  if (legacyId !== legacySession()) return [];
  const onServer = new Set(remote.map((c) => c.id));
  await Promise.all(local.filter((c) => !onServer.has(c.id)).map((cook) => savedCook(cook, legacyId)));
  if (legacyId !== legacySession()) return [];
  const here = new Set(local.map((c) => c.id));
  const merged = kept([...local, ...remote.filter((c) => !here.has(c.id))]);
  save(COOKS_KEY, merged);
  const ids = (cooks, fan) => cooks.filter((c) => c.form.fan === fan).map((c) => c.id).join();
  return [false, true].filter((fan) => ids(local, fan) !== ids(merged, fan));
}
