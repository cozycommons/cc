import { canBridge, legacy, scopedStorageKey } from './legacy.js';
import { appsSession, legacySession, legacyWrite } from './identity.js';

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

// Uploads and forgets under way. A forget waits for the uploads, so none lands after its delete,
// and a sync waits for the forgets, so it never reads cooks that are about to go.
const writes = new Set();
const forgets = new Set();
function track(set, promise) {
  const done = () => set.delete(promise);
  set.add(promise);
  promise.then(done, done);
  return promise;
}
const settled = (set) => Promise.allSettled([...set]);

function savedCook(cook, legacyId = legacySession()) {
  const body = toServer(cook);
  return track(writes, legacyId ? legacyWrite('save', { userId: legacyId, cook: body })
    : request(`/cooks/${cook.id}`, { method: 'PUT', body }));
}

export const uploadCook = (cook) => savedCook(cook);

const importedKey = (user) => `chefs.legacy-cooks-imported:${user}`; // the bridge has nothing left to copy
const localImportedKey = (user) => `chefs.legacy-local-imported:${user}`; // ids of this browser's own cooks
const forgottenKey = (user, equipment) => `chefs.cooks-forgotten:${user}:${equipment}`;
const forgottenAt = (user, equipment) => load(forgottenKey(user, equipment), 0);

export function forgetCooks(fan) {
  const legacyId = legacySession();
  const equipment = equipmentOf(fan);
  save(forgottenKey(legacyId ?? appsSession(), equipment), Date.now());
  return track(forgets, settled(writes).then(() => legacyId ? legacyWrite('forget', { userId: legacyId, equipment })
    : request(`/cooks?equipment=${equipment}`, { method: 'DELETE' })));
}

// Returns a test for cooks whose oven has not been forgotten, in any tab, since this call.
function notForgottenSince(user) {
  const before = new Map([false, true].map((fan) => [fan, forgottenAt(user, equipmentOf(fan))]));
  return (cook) => forgottenAt(user, equipmentOf(cook.form.fan)) === before.get(cook.form.fan);
}

// Adds cooks to the ones kept here now, which may have changed since `before` was read. Returns the
// oven settings that differ from `before`.
function merge(before, cooks) {
  const latest = load(COOKS_KEY, []);
  const here = new Set(latest.map((c) => c.id));
  const merged = kept([...latest, ...cooks.filter((c) => !here.has(c.id))]);
  save(COOKS_KEY, merged);
  const ids = (list, fan) => list.filter((c) => c.form.fan === fan).map((c) => c.id).join();
  return [false, true].filter((fan) => ids(before, fan) !== ids(merged, fan));
}

// Merges this browser's cooks with the account's. Returns the oven settings
// whose cooks changed here, which need refitting.
export async function syncCooks() {
  const legacyId = legacySession();
  if (forgets.size) await settled(forgets);
  const stillKept = notForgottenSince(legacyId ?? appsSession());
  const local = kept(load(COOKS_KEY, []));
  save(COOKS_KEY, local); // ids for older cooks, before any upload names them
  const lists = await Promise.all([false, true].map((fan) => legacyId
    ? legacy('list', { userId: legacyId, equipment: equipmentOf(fan) }) : request(`/cooks?equipment=${equipmentOf(fan)}`)));
  if (legacyId !== legacySession()) return [];
  const remote = lists.flat().map(fromServer);
  const onServer = new Set(remote.map((c) => c.id));
  await Promise.all(local.filter((c) => !onServer.has(c.id) && stillKept(c)).map((cook) => savedCook(cook, legacyId)));
  if (legacyId !== legacySession()) return [];
  return merge(local, remote.filter(stillKept));
}

// Cooks this browser kept for the same person's old Commons session, in case one never uploaded.
function localLegacyCooks(user) {
  try {
    const key = `${COOKS_KEY}:commons:${user}`;
    const cooks = load(key);
    if (!Array.isArray(cooks)) return [];
    const identified = kept(cooks);
    save(key, identified);
    return identified.map(toServer);
  } catch { return []; }
}

async function bridgedCooks(user) {
  const profile = await legacy('profile');
  if (profile?.user_id !== user) return null;
  const lists = await Promise.all([false, true].map((fan) => legacy('list', { userId: user, equipment: equipmentOf(fan) })));
  return lists.flat();
}

// Uploads old cooks, except those of an oven forgotten after they started. The Worker checks that too,
// for ovens forgotten on another device. Returns the cooks now in the account and the ids to try again.
async function uploadLegacyCooks(user, cooks) {
  const wanted = cooks.filter((cook) => Date.parse(cook.started_at) > forgottenAt(user, cook.equipment));
  const results = await Promise.allSettled(wanted.map((cook) => track(writes,
    request(`/cooks/${cook.id}?source=legacy`, { method: 'PUT', body: cook }))));
  return {
    saved: wanted.filter((_, index) => results[index].status === 'fulfilled' && !results[index].value?.forgotten).map(fromServer),
    failed: new Set(wanted.filter((_, index) => results[index].status === 'rejected').map((cook) => cook.id)),
  };
}

async function importLegacyCooks(user) {
  if (forgets.size) await settled(forgets);
  const stillKept = notForgottenSince(user);
  const before = load(COOKS_KEY, []);
  let changed = [];

  const done = new Set(load(localImportedKey(user), []));
  const mine = localLegacyCooks(user);
  const waiting = mine.filter((cook) => !done.has(cook.id));
  if (waiting.length) {
    const { saved, failed } = await uploadLegacyCooks(user, waiting);
    save(localImportedKey(user), mine.map((cook) => cook.id).filter((id) => !failed.has(id)));
    changed = merge(before, saved.filter(stillKept));
  }

  if (!canBridge() || load(importedKey(user))) return changed;
  const bridged = await bridgedCooks(user).catch(() => null);
  if (!bridged) return changed;
  const { saved, failed } = await uploadLegacyCooks(user, bridged);
  if (!failed.size) save(importedKey(user), 1);
  return merge(before, saved.filter(stillKept));
}

// Copies the old Commons account's cooks into this Apps account, once per person and browser. Kept apart
// from syncCooks() because the bridge can take seconds to answer. Returns the changed oven settings.
// Never rejects: an unreachable bridge, another account or a failed upload is tried again next visit.
let importing;
export function importCooks() {
  const user = appsSession();
  if (!user) return Promise.resolve([]);
  importing ??= importLegacyCooks(user).catch(() => []).finally(() => { importing = undefined; });
  return importing;
}
