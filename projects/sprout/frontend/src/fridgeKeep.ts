import type { FridgeLibraryItem } from "./api";
import { isLibraryList } from "./libraries";

const CACHE = "sprout-fridge-1";
const LIST = "sprout:libraries:";
const listKey = (userId: string | null) => `${LIST}${userId}`;
const urlOf = (libraryId: string, path: string) => new URL(`/_kept/${libraryId}/${path}`, window.location.origin).href;

// A published library never changes, so its files can be reused until the library is gone from the list.
export async function keptJson(libraryId: string, path: string, load: () => Promise<unknown>): Promise<unknown> {
  const cache = await globalThis.caches?.open(CACHE).catch(() => undefined);
  const url = urlOf(libraryId, path);
  const held = await cache?.match(url).then((response) => response?.json(), () => undefined);
  if (held !== undefined) return held;
  const data = await load();
  await cache?.put(url, Response.json(data)).catch(() => undefined);
  return data;
}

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
  void dropFiles((url) => !libraries.some(({ library_id }) => url.includes(`/_kept/${library_id}/`)));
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
  for (const key of Object.keys(window.localStorage)) if (key.startsWith(LIST)) window.localStorage.removeItem(key);
  void globalThis.caches?.delete(CACHE).catch(() => undefined);
}
