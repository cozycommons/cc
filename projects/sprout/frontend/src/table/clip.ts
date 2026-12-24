import { FeedManifest, WatchClipV3, type BiteItem } from "../../../src/contracts/watch.ts";
import type { FridgeLibraryItem } from "../api";
import { fetchFridgeJson, safeFridgeMemberUrl } from "../fridgeData";
import type { Phrase } from "./bites";

export interface ClipBite {
  videoUrl: string;
  posterUrl: string | undefined;
  lines: Phrase[];
}

export async function loadClipBite(
  library: FridgeLibraryItem,
  bite: Extract<BiteItem, { kind: "clip" }>,
): Promise<ClipBite> {
  const feed = FeedManifest.parse((await fetchFridgeJson(library.library_id, "feed.json", { maxAttempts: 6 })).data);
  const card = feed.clips.find((entry) => entry.clipId === bite.clipId);
  if (!card) throw new Error("This clip is no longer in the feed.");
  const file = await fetchFridgeJson(library.library_id, card.clipPath, { maxAttempts: 6 });
  const clip = WatchClipV3.parse(file.data);
  const videoUrl = safeFridgeMemberUrl(file.baseUrl, clip.video.path);
  if (!videoUrl) throw new Error("This clip cannot be played.");
  const lines = bite.lineIds.flatMap((id) => {
    const line = clip.lines.find((entry) => entry.id === id);
    const syllables = line?.words.flatMap((word) => word.syllables.map(({ char, reading, tone }) => ({ char, reading, tone })));
    if (!line || !syllables?.length) return [];
    return [
      {
        id: line.id,
        text: line.text,
        english: line.english,
        syllables: syllables.slice(0, 40),
        audio: {
          ref: { label: library.label, path: line.audio.path },
          speakerId: "clip",
          source: "native_clip" as const,
          leadMs: line.audio.leadMs,
          durationMs: line.audio.durationMs,
        },
        f0: line.f0,
      },
    ];
  });
  return { videoUrl, posterUrl: safeFridgeMemberUrl(file.baseUrl, clip.poster.path), lines };
}
