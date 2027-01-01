import { FeedManifest, WatchClipV3, type MediaRef } from "../../../src/contracts/watch.ts";
import type { StarterLanguage } from "../languages";
import { fridgeApi } from "../api";
import { fetchFridgeJson } from "../fridgeData";
import { newestPerLabel, WATCH_FEED_LABEL } from "../libraries";
import { content, type Listen } from "./content";

export interface ListenCheck extends Listen {
  audio: MediaRef | null;
}

export const starterChecks = (lane: StarterLanguage): ListenCheck[] =>
  content[lane].listen.map((check) => ({ ...check, audio: null }));

export async function clipChecks(lane: StarterLanguage): Promise<ListenCheck[]> {
  const library = newestPerLabel(await fridgeApi.library()).find((item) => item.label === WATCH_FEED_LABEL);
  if (!library) return starterChecks(lane);
  const read = (path: string) => fetchFridgeJson(library.library_id, path, { maxAttempts: 3 });
  const feed = FeedManifest.parse((await read("feed.json")).data);
  const cards = feed.clips.filter((card) => card.lane === lane && card.kidSafe).sort((a, b) => a.band - b.band);
  if (cards.length < 2) return starterChecks(lane);
  return Promise.all(
    [cards[0], cards[cards.length - 1]].map(async (card, i) => {
      const clip = WatchClipV3.parse((await read(card.clipPath)).data);
      const line = clip.lines.find((entry) => entry.shadow.ok) ?? clip.lines[0];
      return {
        ...content[lane].listen[i],
        text: line.text,
        english: line.english,
        audio: { label: library.label, path: line.audio.path },
      };
    }),
  );
}
