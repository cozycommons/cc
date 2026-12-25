import type { MediaRef } from "../../../src/contracts/watch.ts";
import { fridgeApi } from "../api";
import { getFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
import { newestPerLabel } from "../libraries";
import { readOfflineArrayBuffer } from "../offline/offlinePack";

const ATTEMPTS = 6;
const WAIT_MS = 1_200;
const EXPIRED = [401, 403, 410];

export async function loadLineAudio({ label, path }: MediaRef, signal: AbortSignal): Promise<ArrayBuffer | null> {
  try {
    const cached = await readOfflineArrayBuffer({ label, path });
    if (signal.aborted) return null;
    if (cached) return cached;
    const library = newestPerLabel(await fridgeApi.library()).find((item) => item.label === label);
    if (!library) return null;
    let renewTicket = false;
    for (let attempt = 0; attempt < ATTEMPTS && !signal.aborted; attempt++) {
      const ticket = await getFridgeTicket(library.library_id, renewTicket);
      const url = safeFridgeMemberUrl(ticket.base_url, path);
      if (!url) return null;
      const response = await fetch(url, { mode: "cors", credentials: "omit", signal });
      if (response.ok) return await response.arrayBuffer();
      renewTicket = EXPIRED.includes(response.status);
      if (renewTicket) continue;
      if (response.status < 500 && response.status !== 409) return null;
      if (attempt === 0) void fridgeApi.warm(library.library_id, [path]).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
    }
  } catch {
    return null;
  }
  return null;
}
