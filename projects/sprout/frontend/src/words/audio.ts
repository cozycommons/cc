import { useCallback, useEffect, useRef } from "react";
import type { MediaRef } from "../../../src/contracts/watch.ts";
import { fridgeApi, type FridgeLibraryItem } from "../api";
import { getFridgeTicket, peekFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
import { newestPerLabel } from "../libraries";
import { starterAudioUrl } from "../starterAudio";

export interface ClipAudio {
  prepare: (refs: readonly MediaRef[]) => Promise<void>;
  play: (ref: MediaRef) => Promise<void>;
  stop: () => void;
}

export function useClipAudio(feedLibrary: FridgeLibraryItem | null): ClipAudio {
  const ids = useRef(new Map<string, string>());
  const player = useRef<HTMLAudioElement | null>(null);
  const turn = useRef(0);
  if (feedLibrary) ids.current.set(feedLibrary.label, feedLibrary.library_id);

  const stop = useCallback(() => {
    turn.current += 1;
    player.current?.pause();
  }, []);

  useEffect(() => stop, [stop]);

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
      for (const label of new Set(refs.filter((ref) => !starterAudioUrl(ref)).map((ref) => ref.label))) {
        await getFridgeTicket(await libraryId(label));
      }
    },
    [libraryId],
  );

  const urlOf = useCallback(
    async (ref: MediaRef) => {
      const known = ids.current.get(ref.label);
      const ticket = (known && peekFridgeTicket(known)) || (await getFridgeTicket(await libraryId(ref.label)));
      return safeFridgeMemberUrl(ticket.base_url, ref.path);
    },
    [libraryId],
  );

  const play = useCallback(
    async (ref: MediaRef) => {
      stop();
      const mine = turn.current;
      const url = starterAudioUrl(ref) ?? (await urlOf(ref));
      if (!url) throw new Error("Invalid clip path");
      if (turn.current !== mine) return;
      const audio = (player.current ??= new Audio());
      audio.src = url;
      try {
        await audio.play();
      } catch (error) {
        if (turn.current === mine) throw error;
      }
    },
    [urlOf, stop],
  );

  return { prepare, play, stop };
}
