import type { FridgeLibraryItem } from "./api";

export const WATCH_FEED_LABEL = "sprout-watch-feed";
export const SCREENING_LABEL = "sprout-movies-tv";
export const DICT_LABEL = "sprout-dict";
export const CURRICULUM_LABEL = "sprout-curriculum";

const dataLabels = new Set([
  "sprout-packs", "sprout-corpus", "sprout-show-units", "course-layout", SCREENING_LABEL, WATCH_FEED_LABEL, DICT_LABEL, CURRICULUM_LABEL,
]);

const filled = (value: unknown) => typeof value === "string" && value.trim() !== "";

/** Every item must be whole: one bad entry means the list cannot say which kept files are still wanted. */
export function isLibraryList(value: unknown): value is FridgeLibraryItem[] {
  return Array.isArray(value) && value.every((item: Partial<FridgeLibraryItem> | null) =>
    typeof item === "object" && item !== null && filled(item.library_id) && filled(item.label) && filled(item.kind) &&
    typeof item.published_at === "string" && !Number.isNaN(Date.parse(item.published_at)));
}

const publishedAt = (item: FridgeLibraryItem) => Date.parse(item.published_at) || 0;

export function newestPerLabel(items: readonly FridgeLibraryItem[]): FridgeLibraryItem[] {
  const newest = new Map<string, FridgeLibraryItem>();
  for (const item of items) {
    const current = newest.get(item.label);
    if (!current || publishedAt(item) > publishedAt(current)) newest.set(item.label, item);
  }
  return items.filter((item) => newest.get(item.label) === item);
}

export function courseLibraries(items: readonly FridgeLibraryItem[]): FridgeLibraryItem[] {
  return items.filter((item) => !dataLabels.has(item.label));
}
