import type { MediaRef } from "../../../src/contracts/watch.ts";
import { fridgeApi, type FridgeLibraryItem } from "../api";
import { getFridgeTicket, peekFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
import { newestPerLabel } from "../libraries";

export interface ClipPlaybackEngine {
  prepare?: (refs: readonly MediaRef[]) => Promise<void>;
  playClip: (ref: MediaRef, rate: number, signal: AbortSignal) => Promise<boolean>;
  stop: () => void;
  dispose: () => void;
}

type PitchPreservingAudio = HTMLAudioElement & {
  preservesPitch?: boolean;
  mozPreservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
};

function applyRate(audio: PitchPreservingAudio, rate: number): void {
  audio.playbackRate = rate;
  if ("preservesPitch" in audio) audio.preservesPitch = true;
  if ("mozPreservesPitch" in audio) audio.mozPreservesPitch = true;
  if ("webkitPreservesPitch" in audio) audio.webkitPreservesPitch = true;
}

export function createFridgeClipPlayer(feedLibrary: FridgeLibraryItem | null): ClipPlaybackEngine {
  const libraryIds = new Map<string, string>();
  if (feedLibrary) libraryIds.set(feedLibrary.label, feedLibrary.library_id);

  let audio: PitchPreservingAudio | null = null;
  let cancelActive: (() => void) | null = null;

  const resolveLibraryId = async (label: string): Promise<string | null> => {
    if (!libraryIds.has(label)) {
      const items = await fridgeApi.library().catch(() => []);
      for (const item of newestPerLabel(items)) {
        libraryIds.set(item.label, item.library_id);
      }
    }
    return libraryIds.get(label) ?? null;
  };

  const resolveUrl = async (ref: MediaRef, forceRefresh: boolean): Promise<string | null> => {
    const libraryId = await resolveLibraryId(ref.label);
    if (!libraryId) return null;
    const ticket =
      (!forceRefresh && peekFridgeTicket(libraryId)) ||
      (await getFridgeTicket(libraryId, forceRefresh).catch(() => null));
    if (!ticket) return null;
    return safeFridgeMemberUrl(ticket.base_url, ref.path) ?? null;
  };

  const stop = () => {
    if (cancelActive) {
      const fn = cancelActive;
      cancelActive = null;
      fn();
    }
    if (audio) {
      audio.pause();
    }
  };

  const playUrlOnce = (url: string, rate: number, signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted || typeof Audio === "undefined") return Promise.resolve(false);
    const player = (audio ??= new Audio() as PitchPreservingAudio);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (cancelActive === onCancel) cancelActive = null;
        signal.removeEventListener("abort", onCancel);
        player.onended = null;
        player.onerror = null;
        resolve(ok);
      };
      const onCancel = () => {
        player.pause();
        finish(false);
      };
      cancelActive = onCancel;
      signal.addEventListener("abort", onCancel, { once: true });
      player.onended = () => finish(true);
      player.onerror = () => finish(false);
      player.src = url;
      player.currentTime = 0;
      applyRate(player, rate);
      void Promise.resolve(player.play()).catch(() => finish(false));
    });
  };

  return {
    async prepare(refs) {
      for (const label of new Set(refs.map((ref) => ref.label))) {
        const id = await resolveLibraryId(label);
        if (id) await getFridgeTicket(id).catch(() => undefined);
      }
    },
    async playClip(ref, rate, signal) {
      if (signal.aborted) return false;
      const url = await resolveUrl(ref, false);
      if (signal.aborted || !url) return false;
      const played = await playUrlOnce(url, rate, signal);
      if (played || signal.aborted) return played;
      const renewedUrl = await resolveUrl(ref, true);
      if (signal.aborted || !renewedUrl || renewedUrl === url) return false;
      return playUrlOnce(renewedUrl, rate, signal);
    },
    stop,
    dispose() {
      stop();
      if (audio) {
        audio.src = "";
        audio = null;
      }
    },
  };
}
