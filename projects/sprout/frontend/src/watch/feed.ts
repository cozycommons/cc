import type { ExamplesIndex, FeedCard, FeedManifest, LaneType } from "../../../src/contracts/watch.ts";
import { rankCardsForTargetBand, type NudgeDirection } from "../adaptive/tuner";

export type FeedFilter = "all" | "kids" | `pattern:${string}` | `patterns:${string}`;

export interface FilterOption {
  value: FeedFilter;
  label: string;
}

export interface CustomPatternFilter {
  patternIds: readonly string[];
  label: string;
}

const featured = ["其實", "原來", "所以", "跟住", "雖然"];

interface FeedScope {
  feed: FeedManifest;
  lane: LaneType;
  kidsOnly: boolean;
}

export function multiPatternFilter(patternIds: readonly string[]): FeedFilter {
  return `patterns:${[...new Set(patternIds.filter(Boolean))].join(",")}`;
}

export function parseMultiPatternFilter(filter: FeedFilter): string[] | null {
  if (!filter.startsWith("patterns:")) return null;
  const ids = filter
    .slice("patterns:".length)
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return ids.length > 0 ? [...new Set(ids)] : null;
}

const inScope = ({ feed, lane, kidsOnly }: FeedScope) =>
  feed.clips.filter((clip) => clip.lane === lane && (!kidsOnly || clip.kidSafe));

export function filterOptions(scope: FeedScope & { customFilter?: CustomPatternFilter | null }): FilterOption[] {
  const clips = inScope(scope);
  const rank = (label: string) => (featured.includes(label) ? featured.indexOf(label) : featured.length);
  const patterns = scope.feed.patterns
    .filter((pattern) => clips.some((clip) => clip.patternTags.includes(pattern.id)))
    .sort((a, b) => rank(a.label) - rank(b.label));
  const all: FilterOption = { value: "all", label: "All" };
  const kids: FilterOption = { value: "kids", label: "Kids" };
  const words = patterns.map((pattern): FilterOption => ({ value: `pattern:${pattern.id}`, label: pattern.label }));
  const custom = scope.customFilter;
  const customOption: FilterOption[] =
    custom && custom.patternIds.length > 0 && clips.some((clip) => clip.patternTags.some((tag) => custom.patternIds.includes(tag)))
      ? [{ value: multiPatternFilter(custom.patternIds), label: custom.label }]
      : [];
  if (scope.kidsOnly) return [kids, ...customOption, ...words];
  return [all, ...customOption, ...words, ...(clips.some((clip) => clip.kidSafe) ? [kids] : [])];
}

export function feedCards(
  scope: FeedScope & { filter: FeedFilter; earBand: number | null; adaptiveDirection?: NudgeDirection | null },
): FeedCard[] {
  const { feed, filter, earBand, adaptiveDirection } = scope;
  const clips = inScope(scope);
  const multi = parseMultiPatternFilter(filter);
  if (multi) {
    const wanted = new Set(multi);
    const matchCount = (clip: FeedCard) => clip.patternTags.filter((tag) => wanted.has(tag)).length;
    const score = (clip: FeedCard) =>
      Math.max(
        0,
        ...feed.gluePacks
          .flatMap((pack) => pack.moments)
          .filter((moment) => wanted.has(moment.patternId) && moment.clipId === clip.clipId)
          .map((moment) => moment.interestScore),
      );
    return clips
      .filter((clip) => matchCount(clip) > 0)
      .sort((a, b) => matchCount(b) - matchCount(a) || score(b) - score(a));
  }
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
  const filtered = clips.filter((clip) => filter !== "kids" || clip.kidSafe);
  if (earBand !== null && adaptiveDirection) {
    return rankCardsForTargetBand(filtered, earBand, adaptiveDirection);
  }
  const stretch = (clip: FeedCard) => (earBand === null ? 0 : Math.max(0, clip.band - earBand));
  return filtered.sort((a, b) => stretch(a) - stretch(b));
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
