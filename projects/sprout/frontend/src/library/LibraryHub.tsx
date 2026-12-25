import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { FridgeLibraryItem, OpenBank, SproutState } from "../api";
import { CorpusView } from "../components/CorpusView";
import { CoursesView } from "../components/CoursesView";
import { EmptyShelf } from "../components/EmptyShelf";
import { ScreeningLibrary } from "../components/ScreeningLibrary";
import { librarySections, type LibrarySection } from "../navigation";
import type { CourseModel, Lesson } from "../original/courses";
import { findCatalogLibrary } from "../roadmapModel";
import type { CourseTarget, ShellProps } from "../shell";
import { sectionNames } from "./sections";

export interface LibraryHubProps {
  section: LibrarySection;
  onSectionChange: (section: LibrarySection) => void;
  state: SproutState;
  userId: string | null;
  openBank: OpenBank | null;
  courseItems: FridgeLibraryItem[];
  screening: FridgeLibraryItem | null;
  corpusLibrary: FridgeLibraryItem | null;
  courseTarget: CourseTarget | null;
  showId: string | null;
  practice: ReactNode;
  onToggleLessonDone: (lessonId: string, courseId: string, completed: boolean) => Promise<void>;
  onOpenWords: () => void;
  onShadow: ShellProps["onShadow"];
  onRefreshState: () => Promise<void>;
}

export function LibraryHub({
  section,
  onSectionChange,
  state,
  userId,
  openBank,
  courseItems,
  screening,
  corpusLibrary,
  courseTarget,
  showId,
  practice,
  onToggleLessonDone,
  onOpenWords,
  onShadow,
  onRefreshState,
}: LibraryHubProps) {
  const [localCourseTarget, setLocalCourseTarget] = useState<CourseTarget | null>(null);
  const [localShowId, setLocalShowId] = useState<string | null>(null);
  const [catalogModels, setCatalogModels] = useState<CourseModel[]>([]);

  useEffect(() => {
    setLocalCourseTarget(null);
  }, [courseTarget]);

  useEffect(() => {
    setLocalShowId(null);
  }, [showId]);

  const effectiveCourseTarget = localCourseTarget ?? courseTarget;
  const effectiveShowId = localShowId ?? showId;
  const catalogLibraryId = findCatalogLibrary(courseItems)?.library_id ?? null;

  const openShow = useCallback(
    (id: string) => {
      setLocalShowId(id);
      onSectionChange("movies");
    },
    [onSectionChange],
  );

  const openCourse = useCallback(
    (courseId: string) => {
      setLocalCourseTarget({ courseId });
      onSectionChange("courses");
    },
    [onSectionChange],
  );

  const openLesson = useCallback(
    (lesson: Lesson) => {
      setLocalCourseTarget({ lessonId: lesson.id });
      onSectionChange("courses");
    },
    [onSectionChange],
  );

  return (
    <Tabs
      value={section}
      onValueChange={(value) => {
        const next = librarySections.find((key) => key === value);
        if (next) onSectionChange(next);
      }}
    >
      <TabsList className="sf-sections" aria-label="Library sections">
        {librarySections.map((key) => (
          <TabsTab key={key} value={key}>{sectionNames[key]}</TabsTab>
        ))}
      </TabsList>
      <div className="sp-page sf-legacy">
        <TabsPanel value="courses">
          <CoursesView
            lane={state.prefs.primary_lane}
            libraries={courseItems}
            userId={userId}
            completedLessons={state.completed_lessons ?? []}
            target={effectiveCourseTarget}
            screeningLibraryId={screening?.library_id ?? null}
            onOpenShow={openShow}
            onCatalogModels={setCatalogModels}
            onToggleLessonDone={onToggleLessonDone}
            onShadow={onShadow}
            onJumpSpeak={() => onSectionChange("practice")}
            onJumpReview={onOpenWords}
          />
        </TabsPanel>
        <TabsPanel value="movies">
          {screening ? (
            <ScreeningLibrary
              key={`${screening.library_id} ${effectiveShowId}`}
              libraryId={screening.library_id}
              openId={effectiveShowId}
              userId={userId}
              courseModels={catalogModels}
              catalogLibraryId={catalogLibraryId}
              completedLessons={state.completed_lessons ?? []}
              onOpenCourse={openCourse}
              onOpenLesson={openLesson}
            />
          ) : (
            <EmptyShelf title="No shows here yet">Movies and episodes you add to Cozy Fridge for Sprout show up here.</EmptyShelf>
          )}
        </TabsPanel>
        <TabsPanel value="practice">{practice}</TabsPanel>
        <TabsPanel value="corpus">
          <CorpusView
            lane={state.prefs.primary_lane}
            tutorSessions={state.tutor_sessions}
            learnShelf={openBank?.learn_shelf ?? []}
            fridgeCorpusLib={corpusLibrary}
            onRefreshState={onRefreshState}
          />
        </TabsPanel>
      </div>
    </Tabs>
  );
}
