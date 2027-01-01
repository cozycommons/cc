import { useCallback, useMemo, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import type { FridgeLibraryItem, Lane } from "../api";
import type { CourseModel } from "../original/courses";
import { findCatalogLibrary } from "../roadmapModel";
import type { CourseTarget, ShellProps } from "../shell";
import { EmptyShelf } from "./EmptyShelf";
import { FridgeCourses } from "./FridgeCourses";
import { FridgeCourseStudio } from "./FridgeCourseStudio";

const CATALOG_PACK_RE = /^sprout-(catalog(-v\d+)?$|lessons|pdfs|extra-videos|videos|canto-mando-|cantonese-)/;

export interface CoursesViewProps {
  lane: Lane;
  libraries: FridgeLibraryItem[];
  userId: string | null;
  completedLessons: string[];
  target?: CourseTarget | null;
  screeningLibraryId?: string | null;
  onBrowseShows?: () => void;
  onOpenShow?: (showId: string) => void;
  onCatalogModels?: (models: CourseModel[]) => void;
  onToggleLessonDone?: (lessonId: string, courseId: string, completed: boolean) => Promise<void> | void;
  onShadow: ShellProps["onShadow"];
  onJumpSpeak: () => void;
  onJumpReview?: () => void;
}

export function CoursesView({
  libraries,
  onBrowseShows,
  onCatalogModels,
  ...studio
}: CoursesViewProps) {
  const [catalogLabels, setCatalogLabels] = useState<ReadonlySet<string>>(new Set());
  const catalog = findCatalogLibrary(libraries);

  const handleCatalogModels = useCallback(
    (models: CourseModel[]) => {
      const labels = new Set<string>();
      for (const model of models) {
        if (model.course.fridgeLabel) labels.add(model.course.fridgeLabel);
        if (model.course.pdfLabel) labels.add(model.course.pdfLabel);
        for (const stop of model.stops) {
          for (const lesson of stop.lessons) {
            for (const video of lesson.videos) {
              if (video.fridgeLabel) labels.add(video.fridgeLabel);
            }
          }
        }
      }
      setCatalogLabels(labels);
      onCatalogModels?.(models);
    },
    [onCatalogModels],
  );

  const others = useMemo(
    () =>
      catalog
        ? libraries.filter(
            (item) => !CATALOG_PACK_RE.test(item.label) && !catalogLabels.has(item.label),
          )
        : libraries,
    [catalog, libraries, catalogLabels],
  );

  if (libraries.length === 0) {
    if (studio.screeningLibraryId && onBrowseShows) {
      return (
        <EmptyShelf title="Watch a show" action={<Button className="sf-btn" onClick={onBrowseShows}>Browse shows and movies</Button>}>
          Your video library is ready. Courses you add will appear here.
        </EmptyShelf>
      );
    }
    return (
      <EmptyShelf title="No courses here yet">
        Courses you add to Cozy Fridge for Sprout show up here, with your progress.
      </EmptyShelf>
    );
  }
  return (
    <div className="sp-stack">
      {catalog && (
        <FridgeCourseStudio
          {...studio}
          fridgeItems={libraries}
          onCatalogModels={handleCatalogModels}
        />
      )}
      {others.length > 0 && <FridgeCourses items={others} userId={studio.userId} />}
    </div>
  );
}
