import { fridgeApi } from "../api";
import { getFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
import { labelForOfflineLibrary, readOfflineBlob } from "../offline/offlinePack";

const MAX_ATTEMPTS = 18;
const RETRY_MS = 2200;
const expired = new Set([401, 403, 410]);
const thawing = new Set([409, 502, 503, 504]);

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

export async function fetchFridgeBlob(
  libraryId: string,
  path: string,
  signal: AbortSignal,
  options?: { label?: string; bypassOfflineCache?: boolean },
): Promise<Blob> {
  signal.throwIfAborted();
  if (!options?.bypassOfflineCache) {
    const label = options?.label ?? labelForOfflineLibrary(libraryId);
    if (label) {
      const cached = await readOfflineBlob({ label, path });
      signal.throwIfAborted();
      if (cached) return cached;
    }
  }
  let refresh = false;
  let warmed = false;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    signal.throwIfAborted();
    const ticket = await getFridgeTicket(libraryId, refresh);
    const url = safeFridgeMemberUrl(ticket.base_url, path);
    if (!url) throw new Error("Invalid clip path");
    const response = await fetch(url, { mode: "cors", credentials: "omit", signal }).catch(() => null);
    signal.throwIfAborted();
    if (response?.ok) return response.blob();
    refresh = response !== null && expired.has(response.status);
    if (refresh) continue;
    if (response && !thawing.has(response.status)) throw new Error(`Could not load the clip (${response.status})`);
    if (!warmed) {
      warmed = await fridgeApi.warm(libraryId, [path]).then(
        () => true,
        () => false,
      );
    }
    await wait(RETRY_MS, signal);
  }
  throw new Error("Timed out loading the clip");
}
