import type { FridgeLibraryItem, Lane } from "../api";
import { findCatalogLibrary } from "../roadmapModel";
import type { CourseTarget } from "../shell";
import { EmptyShelf } from "./EmptyShelf";
import { FridgeCourses } from "./FridgeCourses";
import { FridgeCourseStudio } from "./FridgeCourseStudio";

const CATALOG_PACK_RE = /^sprout-(catalog(-v\d+)?$|pdfs|extra-videos|canto-mando-|cantonese-)/;

export interface CoursesViewProps {
  lane: Lane;
  libraries: FridgeLibraryItem[];
  userId: string | null;
  completedLessons: string[];
  target?: CourseTarget | null;
  onToggleLessonDone?: (lessonId: string, courseId: string, completed: boolean) => Promise<void> | void;
  onJumpSpeak: () => void;
  onJumpReview?: () => void;
}

export function CoursesView({ libraries, ...studio }: CoursesViewProps) {
  const catalog = findCatalogLibrary(libraries);
  const others = catalog ? libraries.filter((item) => !CATALOG_PACK_RE.test(item.label)) : libraries;
  if (libraries.length === 0) {
    return (
      <EmptyShelf title="No courses here yet">
        Courses you add to Cozy Fridge for Sprout show up here, with your progress.
      </EmptyShelf>
    );
  }
  return (
    <div className="sp-stack">
      {catalog && <FridgeCourseStudio {...studio} fridgeItems={libraries} />}
      {others.length > 0 && <FridgeCourses items={others} />}
    </div>
  );
}
