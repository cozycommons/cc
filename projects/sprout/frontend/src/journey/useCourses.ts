import { useEffect, useMemo, useState } from "react";
import type { FridgeLibraryItem } from "../api";
import { courseModels, loadTouched } from "../courseProgress";
import { loadFridgeCatalog } from "../fridgeData";
import type { CourseModel } from "../original/courses";
import { findCatalogLibrary, type SproutFridgeCatalog } from "../roadmapModel";

export interface Courses {
  libraryId: string | null;
  loading: boolean;
  models: CourseModel[];
}

export function useCourses(libraries: FridgeLibraryItem[], userId: string | null, completed: readonly string[]): Courses {
  const libraryId = findCatalogLibrary(libraries)?.library_id ?? null;
  const [loaded, setLoaded] = useState<{ libraryId: string; catalog: SproutFridgeCatalog | null } | null>(null);

  useEffect(() => {
    if (!libraryId) return;
    const controller = new AbortController();
    const settle = (catalog: SproutFridgeCatalog | null) => {
      if (!controller.signal.aborted) setLoaded({ libraryId, catalog });
    };
    loadFridgeCatalog(libraryId, { signal: controller.signal }).then(({ catalog }) => settle(catalog), () => settle(null));
    return () => controller.abort();
  }, [libraryId]);

  const current = loaded?.libraryId === libraryId ? loaded : null;
  return useMemo(
    () => ({
      libraryId,
      loading: libraryId !== null && current === null,
      models: current?.catalog ? courseModels(current.catalog, new Set(completed), loadTouched(userId)) : [],
    }),
    [libraryId, current, completed, userId],
  );
}
