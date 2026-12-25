import type { ExamplesIndex, FeedCard, FeedManifest, LaneType } from "../../../src/contracts/watch.ts";

export type FeedFilter = "all" | "kids" | `pattern:${string}`;

export interface FilterOption {
  value: FeedFilter;
  label: string;
}

const featured = ["其實", "原來", "所以", "跟住", "雖然"];

interface FeedScope {
  feed: FeedManifest;
  lane: LaneType;
  kidsOnly: boolean;
}

const inScope = ({ feed, lane, kidsOnly }: FeedScope) =>
  feed.clips.filter((clip) => clip.lane === lane && (!kidsOnly || clip.kidSafe));

export function filterOptions(scope: FeedScope): FilterOption[] {
  const clips = inScope(scope);
  const rank = (label: string) => (featured.includes(label) ? featured.indexOf(label) : featured.length);
  const patterns = scope.feed.patterns
    .filter((pattern) => clips.some((clip) => clip.patternTags.includes(pattern.id)))
    .sort((a, b) => rank(a.label) - rank(b.label));
  const all: FilterOption = { value: "all", label: "All" };
  const kids: FilterOption = { value: "kids", label: "Kids" };
  const words = patterns.map((pattern): FilterOption => ({ value: `pattern:${pattern.id}`, label: pattern.label }));
  if (scope.kidsOnly) return [kids, ...words];
  return [all, ...words, ...(clips.some((clip) => clip.kidSafe) ? [kids] : [])];
}

export function feedCards(scope: FeedScope & { filter: FeedFilter; earBand: number | null }): FeedCard[] {
  const { feed, filter, earBand } = scope;
  const clips = inScope(scope);
  if (filter.startsWith("pattern:")) {
    const patternId = filter.slice("pattern:".length);
    const score = (clip: FeedCard) =>
      Math.max(
        0,
        ...feed.gluePacks
          .flatMap((pack) => pack.moments)
          .filter((moment) => moment.patternId === patternId && moment.clipId === clip.clipId)
          .map((moment) => moment.interestScore),
      );
    return clips.filter((clip) => clip.patternTags.includes(patternId)).sort((a, b) => score(b) - score(a));
  }
  const stretch = (clip: FeedCard) => (earBand === null ? 0 : Math.max(0, clip.band - earBand));
  return clips.filter((clip) => filter !== "kids" || clip.kidSafe).sort((a, b) => stretch(a) - stretch(b));
}

export function bestClip(
  { feed, lane, kidsOnly }: FeedScope,
  patternIds: readonly string[],
): { clipId: string; lineId?: string; patternId: string } | null {
  const clips = inScope({ feed, lane, kidsOnly });
  const [moment] = feed.gluePacks
    .flatMap((pack) => pack.moments)
    .filter(({ patternId, clipId }) => patternIds.includes(patternId) && clips.some((clip) => clip.clipId === clipId))
    .sort((a, b) => b.interestScore - a.interestScore);
  if (moment) return { clipId: moment.clipId, lineId: moment.lineId, patternId: moment.patternId };
  for (const patternId of patternIds) {
    const clip = clips.find((entry) => entry.patternTags.includes(patternId));
    if (clip) return { clipId: clip.clipId, patternId };
  }
  return null;
}

export type ExampleRef = ExamplesIndex["entries"][string]["refs"][number];

export interface ClipExamples {
  otherClips: number;
  refs: ExampleRef[];
}

export function examplesFor(
  index: ExamplesIndex | null,
  { feed, lexKey, clipId, kidsOnly }: { feed: FeedManifest; lexKey: string; clipId: string; kidsOnly: boolean },
): ClipExamples | null {
  const entry = index?.entries[lexKey];
  if (!entry) return null;
  const playable = new Set(feed.clips.filter((clip) => !kidsOnly || clip.kidSafe).map((clip) => clip.clipId));
  const refs = entry.refs.filter((ref) => ref.clipId !== clipId && playable.has(ref.clipId));
  if (refs.length === 0) return null;
  const listed = new Set(refs.map((ref) => ref.clipId)).size;
  return { otherClips: kidsOnly ? listed : Math.max(listed, entry.total - 1), refs };
}
