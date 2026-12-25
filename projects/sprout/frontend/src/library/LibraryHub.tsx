import type { ReactNode } from "react";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { FridgeLibraryItem, OpenBank, SproutState } from "../api";
import { CorpusView } from "../components/CorpusView";
import { CoursesView } from "../components/CoursesView";
import { EmptyShelf } from "../components/EmptyShelf";
import { ScreeningLibrary } from "../components/ScreeningLibrary";
import { librarySections, type LibrarySection } from "../navigation";
import type { CourseTarget } from "../shell";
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
  onRefreshState,
}: LibraryHubProps) {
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
            target={courseTarget}
            onToggleLessonDone={onToggleLessonDone}
            onJumpSpeak={() => onSectionChange("practice")}
            onJumpReview={onOpenWords}
          />
        </TabsPanel>
        <TabsPanel value="movies">
          {screening ? (
            <ScreeningLibrary key={`${screening.library_id} ${showId}`} libraryId={screening.library_id} openId={showId} />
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
