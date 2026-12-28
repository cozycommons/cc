import type { MediaRef } from "../../../src/contracts/watch.ts";
import { fridgeApi } from "../api";
import { getFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
import { newestPerLabel } from "../libraries";
import { starterAudioUrl } from "../starterAudio";

const ATTEMPTS = 6;
const WAIT_MS = 1_200;
const EXPIRED = [401, 403, 410];

export async function loadLineAudio(ref: MediaRef, signal: AbortSignal, from?: string): Promise<ArrayBuffer | null> {
  const { label, path } = ref;
  try {
    const starter = starterAudioUrl(ref);
    if (starter) {
      const response = await fetch(starter, { signal });
      return response.ok ? await response.arrayBuffer() : null;
    }
    const libraryId = from ?? newestPerLabel(await fridgeApi.library()).find((item) => item.label === label)?.library_id;
    if (!libraryId) return null;
    let renewTicket = false;
    for (let attempt = 0; attempt < ATTEMPTS && !signal.aborted; attempt++) {
      const ticket = await getFridgeTicket(libraryId, renewTicket);
      const url = safeFridgeMemberUrl(ticket.base_url, path);
      if (!url) return null;
      const response = await fetch(url, { mode: "cors", credentials: "omit", signal });
      if (response.ok) return await response.arrayBuffer();
      renewTicket = EXPIRED.includes(response.status);
      if (renewTicket) continue;
      if (response.status < 500 && response.status !== 409) return null;
      if (attempt === 0) void fridgeApi.warm(libraryId, [path]).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
    }
  } catch {
    return null;
  }
  return null;
}
