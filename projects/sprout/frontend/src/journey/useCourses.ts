import { useEffect, useMemo, useState } from "react";
import type { LaneType } from "../../../src/contracts/watch.ts";
import type { FridgeLibraryItem } from "../api";
import { courseLane, courseModels, loadTouched } from "../courseProgress";
import { loadFridgeCatalog } from "../fridgeData";
import type { CourseModel } from "../original/courses";
import { findCatalogLibrary, type SproutFridgeCatalog } from "../roadmapModel";

export interface Courses {
  libraryId: string | null;
  loading: boolean;
  models: CourseModel[];
  touched: ReadonlyMap<string, string>;
  completedIds: ReadonlySet<string>;
}

export function lessonsDoneIn(models: readonly CourseModel[], lane: LaneType): number {
  return models.reduce((sum, model) => sum + (courseLane(model.course) === lane ? model.lessonsDone : 0), 0);
}

export function useCourses(libraries: FridgeLibraryItem[] | null, userId: string | null, completed: readonly string[]): Courses & { failed: boolean; retry: () => void } {
  const libraryId = findCatalogLibrary(libraries ?? [])?.library_id ?? null;
  const [loaded, setLoaded] = useState<{ libraryId: string; catalog: SproutFridgeCatalog | null } | null>(null);

  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!libraryId) return;
    const controller = new AbortController();
    const settle = (catalog: SproutFridgeCatalog | null) => {
      if (!controller.signal.aborted) setLoaded({ libraryId, catalog });
    };
    loadFridgeCatalog(libraryId, { signal: controller.signal }).then(({ catalog }) => settle(catalog), () => settle(null));
    return () => controller.abort();
  }, [libraryId, attempt]);

  const current = loaded?.libraryId === libraryId ? loaded : null;
  return useMemo(() => {
    const completedIds = new Set(completed);
    const touched = loadTouched(userId);
    return {
      libraryId,
      loading: libraries === null || (libraryId !== null && current === null),
      failed: current !== null && current.catalog === null,
      retry: () => {
        setLoaded(null);
        setAttempt((count) => count + 1);
      },
      models: current?.catalog ? courseModels(current.catalog, completedIds, touched) : [],
      touched,
      completedIds,
    };
  }, [libraries, libraryId, current, completed, userId]);
}
