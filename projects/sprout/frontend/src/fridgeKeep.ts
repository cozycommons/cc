import type { FridgeLibraryItem } from "./api";
import { isLibraryList } from "./libraries";

const CACHE = "sprout-fridge-1";
const LIST = "sprout:libraries:";
const listKey = (userId: string | null) => `${LIST}${userId}`;
const urlOf = (libraryId: string, path: string) => new URL(`/_kept/${libraryId}/${path}`, window.location.origin).href;

/** Moves on at sign-out and when the account changes. A load that started before then keeps nothing. */
export let keepTurn = 0;
let keeper: string | null = null;

export function setKeeper(userId: string | null): void {
  if (keeper !== userId) keepTurn += 1;
  keeper = userId;
}

// A published library never changes, so its files can be reused until the library is gone from the list.
export async function keptJson(libraryId: string, path: string, load: () => Promise<unknown>): Promise<unknown> {
  const turn = keepTurn;
  const held = await heldJson(libraryId, path);
  if (held !== undefined) return held;
  const data = await load();
  await holdJson(libraryId, path, data, turn);
  return data;
}

const openCache = () => globalThis.caches?.open(CACHE).catch(() => undefined);

export async function heldJson(libraryId: string, path: string): Promise<unknown> {
  const response = await (await openCache())?.match(urlOf(libraryId, path)).catch(() => undefined);
  return response?.json().catch(() => undefined);
}

export async function holdJson(libraryId: string, path: string, data: unknown, turn: number): Promise<void> {
  const cache = await openCache();
  if (turn !== keepTurn) return;
  await cache?.put(urlOf(libraryId, path), Response.json(data)).catch(() => undefined);
  if (turn !== keepTurn) await cache?.delete(urlOf(libraryId, path)).catch(() => undefined);
}

/** Holds a learner's last working file for a label. It outlives a republish and goes when the label leaves their list or someone else signs in. */
export const lastGoodId = (userId: string, label: string) => `last-good-${encodeURIComponent(userId)}~${encodeURIComponent(label)}`;

export function keptLibraries(userId: string | null): FridgeLibraryItem[] | null {
  try {
    const list: unknown = JSON.parse(window.localStorage.getItem(listKey(userId)) ?? "null");
    return isLibraryList(list) ? list : null;
  } catch {
    return null;
  }
}

export function keepLibraries(userId: string | null, libraries: FridgeLibraryItem[]): void {
  if (!isLibraryList(libraries)) return;
  try {
    window.localStorage.setItem(listKey(userId), JSON.stringify(libraries));
  } catch {
    window.localStorage.removeItem(listKey(userId));
  }
  const wanted = libraries.flatMap(({ library_id, label }) => [library_id, ...(userId === null ? [] : [lastGoodId(userId, label)])]);
  void dropFiles((url) => !wanted.some((id) => url.includes(`/_kept/${id}/`)));
}

async function dropFiles(unwanted: (url: string) => boolean): Promise<void> {
  try {
    const cache = await globalThis.caches?.open(CACHE);
    for (const { url } of (await cache?.keys()) ?? []) if (unwanted(url)) await cache?.delete(url);
  } catch {
    return;
  }
}

export function forgetKept(): void {
  keepTurn += 1;
  for (const key of Object.keys(window.localStorage)) if (key.startsWith(LIST)) window.localStorage.removeItem(key);
  void globalThis.caches?.delete(CACHE).catch(() => undefined);
}
