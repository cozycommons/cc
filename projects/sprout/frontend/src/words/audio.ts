import { useCallback, useEffect, useRef } from "react";
import type { MediaRef } from "../../../src/contracts/watch.ts";
import { fridgeApi, type FridgeLibraryItem } from "../api";
import { getFridgeTicket, peekFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
import { newestPerLabel } from "../libraries";

export interface ClipAudio {
  prepare: (refs: readonly MediaRef[]) => Promise<void>;
  play: (ref: MediaRef) => Promise<void>;
}

export function useClipAudio(feedLibrary: FridgeLibraryItem | null): ClipAudio {
  const ids = useRef(new Map<string, string>());
  const player = useRef<HTMLAudioElement | null>(null);
  if (feedLibrary) ids.current.set(feedLibrary.label, feedLibrary.library_id);

  useEffect(() => () => player.current?.pause(), []);

  const libraryId = useCallback(async (label: string) => {
    if (!ids.current.has(label)) {
      for (const item of newestPerLabel(await fridgeApi.library())) ids.current.set(item.label, item.library_id);
    }
    const id = ids.current.get(label);
    if (!id) throw new Error(`No Fridge access to ${label}`);
    return id;
  }, []);

  const prepare = useCallback(
    async (refs: readonly MediaRef[]) => {
      for (const label of new Set(refs.map((ref) => ref.label))) {
        await getFridgeTicket(await libraryId(label));
      }
    },
    [libraryId],
  );

  const play = useCallback(
    async (ref: MediaRef) => {
      const known = ids.current.get(ref.label);
      const ticket = (known && peekFridgeTicket(known)) || (await getFridgeTicket(await libraryId(ref.label)));
      const url = safeFridgeMemberUrl(ticket.base_url, ref.path);
      if (!url) throw new Error("Invalid clip path");
      const audio = (player.current ??= new Audio());
      audio.src = url;
      await audio.play();
    },
    [libraryId],
  );

  return { prepare, play };
}
