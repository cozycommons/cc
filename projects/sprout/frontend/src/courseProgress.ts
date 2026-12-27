import type { FridgeLibraryItem } from "./api";
import type { LaneType } from "../../src/contracts/watch.ts";
import { languageIds } from "./languages";
import { learnerStorage } from "./learnerStorage";
import { loadFridgeCatalog } from "./fridgeData";
import { asCourse, courseModel, teachesLanguage, type CourseModel } from "./original/courses";
import { prefetchUpcomingLessons } from "./prefetch";
import { findCatalogLibrary, type CatalogCourse, type SproutFridgeCatalog } from "./roadmapModel";

export function readStored(userId: string | null, name: string): unknown {
  try {
    const raw = learnerStorage.getItem(`sprout:${userId ?? "local"}:${name}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function writeStored(userId: string | null, name: string, value: unknown): void {
  try {
    learnerStorage.setItem(`sprout:${userId ?? "local"}:${name}`, JSON.stringify(value));
  } catch {
    return;
  }
}

export function loadDoneSet(userId: string | null): Set<string> {
  const parsed = readStored(userId, "fridge-done");
  return Array.isArray(parsed)
    ? new Set(parsed.filter((entry): entry is string => typeof entry === "string"))
    : new Set();
}

export function loadTouched(userId: string | null): Map<string, string> {
  const parsed = readStored(userId, "fridge-touched");
  if (!parsed || typeof parsed !== "object") return new Map();
  return new Map(
    Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

export function loadSelectedCourse(userId: string | null): string | null {
  const parsed = readStored(userId, "course");
  return typeof parsed === "string" ? parsed : null;
}

export function courseLane({ title, fridgeLabel }: Pick<CatalogCourse, "title" | "fridgeLabel">): LaneType {
  if (/kickstarter/i.test(title)) return "cantonese";
  return languageIds.find((id) => fridgeLabel.startsWith(`sprout-${id}`)) ?? "mandarin";
}

export function courseModels(
  catalog: SproutFridgeCatalog,
  done: ReadonlySet<string>,
  touchedAt: ReadonlyMap<string, string>,
): CourseModel[] {
  return catalog.courses.map((course) =>
    courseModel(asCourse({ ...course, lessons: course.lessons.filter(teachesLanguage) }), { done, touchedAt }),
  );
}

export function currentCourse(models: readonly CourseModel[], lane: LaneType, courseId: string | null): CourseModel | undefined {
  const spoken = models.filter(({ course }) => courseLane(course) === lane);
  const latest = spoken.filter(({ recentAt }) => recentAt).sort((a, b) => b.recentAt.localeCompare(a.recentAt));
  return spoken.find(({ course }) => course.id === courseId) ?? latest[0] ?? spoken[0];
}

export async function prefetchSavedProgress(
  fridgeItems: FridgeLibraryItem[],
  userId: string | null,
  lane: LaneType,
  completedLessons: string[],
  signal: AbortSignal,
): Promise<void> {
  const catalogLib = findCatalogLibrary(fridgeItems);
  if (!catalogLib) return;
  const loaded = await loadFridgeCatalog(catalogLib.library_id, { signal }).catch(() => null);
  if (!loaded || signal.aborted) return;
  const models = courseModels(loaded.catalog, new Set(completedLessons), loadTouched(userId));
  const model = currentCourse(models, lane, loadSelectedCourse(userId)) ?? models[0];
  if (!model) return;
  await prefetchUpcomingLessons(model, new Map(fridgeItems.map((item) => [item.label, item])), signal);
}
