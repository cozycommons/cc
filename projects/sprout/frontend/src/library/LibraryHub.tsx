import type { ReactNode } from "react";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { CourseRef } from "../../../src/contracts/watch.ts";
import type { FridgeLibraryItem, OpenBank, SproutState } from "../api";
import { CorpusView } from "../components/CorpusView";
import { CoursesView, LibraryView, RoadmapView } from "../components/ReferenceViews";
import { ScreeningLibrary } from "../components/ScreeningLibrary";
import { librarySections, type LibrarySection } from "../navigation";

const sectionNames: Record<LibrarySection, string> = {
  courses: "Courses",
  roadmap: "Roadmap",
  movies: "Movies",
  practice: "Practice",
  corpus: "Corpus",
};

export interface LibraryHubProps {
  section: LibrarySection;
  onSectionChange: (section: LibrarySection) => void;
  state: SproutState;
  userId: string | null;
  openBank: OpenBank | null;
  courseItems: FridgeLibraryItem[];
  screening: FridgeLibraryItem | null;
  corpusLibrary: FridgeLibraryItem | null;
  courseLesson: CourseRef | null;
  practice: ReactNode;
  onToggleLessonDone: (lessonId: string, courseId: string, completed: boolean) => Promise<void>;
  onOpenWords: () => void;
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
  courseLesson,
  practice,
  onToggleLessonDone,
  onOpenWords,
  onRefreshState,
}: LibraryHubProps) {
  const courseProps = {
    fridgeCourses: courseItems,
    userId,
    completedLessons: state.completed_lessons,
    onToggleLessonDone,
    onJumpSpeak: () => onSectionChange("practice"),
    onJumpReview: onOpenWords,
  };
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
          <CoursesView {...courseProps} openLesson={courseLesson} />
        </TabsPanel>
        <TabsPanel value="roadmap">
          <RoadmapView {...courseProps} />
        </TabsPanel>
        <TabsPanel value="movies">
          {screening && <ScreeningLibrary key={screening.library_id} libraryId={screening.library_id} />}
          <LibraryView onJumpCorpus={() => onSectionChange("corpus")} />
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
