import { useEffect, useMemo, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Input } from "@ui-sdk/react/input";
import { ArrowUpRight, ChevronRight, Search, X } from "lucide-react";
import { courseModels, loadTouched } from "../courseProgress";
import { loadFridgeCatalog } from "../fridgeData";
import type { CourseModel, Lesson } from "../original/courses";
import { lessonPage, roadmapPage } from "../original/courses";
import { loadScreening, type ScreeningEntry } from "../screening";
import { cleanDisplayTitle } from "./displayText";

export interface LibrarySearchBarProps {
  query: string;
  onQueryChange: (value: string) => void;
  models: readonly CourseModel[];
  catalogLibraryId?: string | null;
  userId?: string | null;
  completedLessons?: readonly string[];
  screeningLibraryId?: string | null;
  shows?: readonly ScreeningEntry[];
  placeholder?: string;
  ariaLabel?: string;
  onSelectCourse?: (courseId: string) => void;
  onSelectLesson?: (lesson: Lesson) => void;
  onSelectShow?: (show: ScreeningEntry) => void;
  hideShowHits?: boolean;
}

const MAX_GROUP_HITS = 6;

function matchesAll(haystack: string, words: readonly string[]): boolean {
  const lower = haystack.toLowerCase();
  return words.every((word) => lower.includes(word));
}

export function LibrarySearchBar({
  query,
  onQueryChange,
  models: providedModels,
  catalogLibraryId = null,
  userId = null,
  completedLessons = [],
  screeningLibraryId,
  shows: providedShows,
  placeholder = "Search courses, lessons and shows",
  ariaLabel = "Search courses, lessons and shows",
  onSelectCourse,
  onSelectLesson,
  onSelectShow,
  hideShowHits = false,
}: LibrarySearchBarProps) {
  const [loadedShows, setLoadedShows] = useState<ScreeningEntry[]>([]);
  const [loadingShows, setLoadingShows] = useState(false);
  const [loadedModels, setLoadedModels] = useState<CourseModel[]>([]);

  const trimmed = query.trim();
  const words = useMemo(
    () => (trimmed ? trimmed.toLowerCase().split(/\s+/).filter(Boolean) : []),
    [trimmed],
  );

  useEffect(() => {
    if (providedModels.length > 0 || !catalogLibraryId || words.length === 0) return;
    const controller = new AbortController();
    let active = true;
    loadFridgeCatalog(catalogLibraryId, { signal: controller.signal }).then(
      ({ catalog }) => {
        if (!active) return;
        setLoadedModels(courseModels(catalog, new Set(completedLessons), loadTouched(userId)));
      },
      () => undefined,
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [providedModels.length, catalogLibraryId, words.length, completedLessons, userId]);

  useEffect(() => {
    if (hideShowHits || providedShows || !screeningLibraryId || words.length === 0) return;
    let active = true;
    setLoadingShows(true);
    loadScreening(screeningLibraryId).then(
      (entries) => {
        if (active) {
          setLoadedShows(entries);
          setLoadingShows(false);
        }
      },
      () => {
        if (active) setLoadingShows(false);
      },
    );
    return () => {
      active = false;
    };
  }, [hideShowHits, providedShows, screeningLibraryId, words.length]);

  const models = providedModels.length > 0 ? providedModels : loadedModels;
  const shows = providedShows ?? loadedShows;

  const courseHits = useMemo(() => {
    if (words.length === 0) return [];
    return models
      .filter((model) => matchesAll(cleanDisplayTitle(model.course.title, "Course"), words))
      .slice(0, MAX_GROUP_HITS);
  }, [models, words]);

  const lessonHits = useMemo(() => {
    if (words.length === 0) return [];
    const hits: { model: CourseModel; stopTitle: string; lesson: Lesson }[] = [];
    for (const model of models) {
      const courseTitle = cleanDisplayTitle(model.course.title, "Course");
      for (const stop of model.stops) {
        const stopTitle = cleanDisplayTitle(stop.title, "Module");
        for (const lesson of stop.lessons) {
          if (!lesson.available) continue;
          const lessonTitle = cleanDisplayTitle(lesson.title, "Lesson");
          if (matchesAll(`${lessonTitle} ${stopTitle} ${courseTitle}`, words)) {
            hits.push({ model, stopTitle, lesson });
            if (hits.length >= MAX_GROUP_HITS) return hits;
          }
        }
      }
    }
    return hits;
  }, [models, words]);

  const showHits = useMemo(() => {
    if (hideShowHits || words.length === 0) return [];
    return shows
      .filter((entry) =>
        matchesAll(
          `${cleanDisplayTitle(entry.title, "Show")} ${cleanDisplayTitle(entry.group, "Collection")}`,
          words,
        ),
      )
      .slice(0, MAX_GROUP_HITS);
  }, [hideShowHits, shows, words]);

  const showPanel = words.length > 0 && (!hideShowHits || courseHits.length > 0 || lessonHits.length > 0);
  const totalHits = courseHits.length + lessonHits.length + showHits.length;

  return (
    <div className="cl-search-wrap">
      <div className="cl-search-box">
        <Search size={18} className="cl-search-icon" aria-hidden="true" />
        <Input
          className="cl-search-input"
          type="search"
          placeholder={placeholder}
          aria-label={ariaLabel}
          value={query}
          onValueChange={onQueryChange}
        />
        {query && (
          <Button
            className="cl-search-clear"
            aria-label="Clear search"
            onClick={() => onQueryChange("")}
          >
            <X size={18} aria-hidden="true" />
          </Button>
        )}
      </div>

      {showPanel && (
        <div className="cl-search-results" role="region" aria-label="Search results">
          {courseHits.length > 0 && (
            <div className="cl-search-group">
              <h2>Courses</h2>
              <ul className="cl-search-list">
                {courseHits.map((model) => {
                  const title = cleanDisplayTitle(model.course.title, "Course");
                  const meta = `${model.lessonsDone} of ${model.lessonsTotal} lessons`;
                  return (
                    <li key={model.course.id}>
                      {onSelectCourse ? (
                        <Button
                          className="cl-search-hit"
                          onClick={() => onSelectCourse(model.course.id)}
                        >
                          <span className="cl-search-hit-text">
                            <strong>{title}</strong>
                            <span>{meta}</span>
                          </span>
                          <ChevronRight size={18} aria-hidden="true" />
                        </Button>
                      ) : (
                        <a className="cl-search-hit" href={roadmapPage(model.course.id)}>
                          <span className="cl-search-hit-text">
                            <strong>{title}</strong>
                            <span>{meta}</span>
                          </span>
                          <ChevronRight size={18} aria-hidden="true" />
                        </a>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {lessonHits.length > 0 && (
            <div className="cl-search-group">
              <h2>Lessons</h2>
              <ul className="cl-search-list">
                {lessonHits.map(({ model, stopTitle, lesson }) => {
                  const title = cleanDisplayTitle(lesson.title, "Lesson");
                  const courseTitle = cleanDisplayTitle(model.course.title, "Course");
                  return (
                    <li key={lesson.id}>
                      {onSelectLesson ? (
                        <Button
                          className="cl-search-hit"
                          onClick={() => onSelectLesson(lesson)}
                        >
                          <span className="cl-search-hit-text">
                            <strong>{title}</strong>
                            <span>{`${courseTitle}, ${stopTitle}`}</span>
                          </span>
                          <ChevronRight size={18} aria-hidden="true" />
                        </Button>
                      ) : (
                        <a className="cl-search-hit" href={lessonPage(lesson)}>
                          <span className="cl-search-hit-text">
                            <strong>{title}</strong>
                            <span>{`${courseTitle}, ${stopTitle}`}</span>
                          </span>
                          <ChevronRight size={18} aria-hidden="true" />
                        </a>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {showHits.length > 0 && (
            <div className="cl-search-group">
              <h2>Shows</h2>
              <ul className="cl-search-list">
                {showHits.map((show) => {
                  const title = cleanDisplayTitle(show.title, "Show");
                  const group = cleanDisplayTitle(show.group, "Collection");
                  if (show.file && onSelectShow) {
                    return (
                      <li key={show.id}>
                        <Button className="cl-search-hit" onClick={() => onSelectShow(show)}>
                          <span className="cl-search-hit-text">
                            <strong>{title}</strong>
                            <span>{group}</span>
                          </span>
                          <ChevronRight size={18} aria-hidden="true" />
                        </Button>
                      </li>
                    );
                  }
                  return (
                    <li key={show.id}>
                      <a
                        className="cl-search-hit"
                        href={`https://drive.google.com/file/d/${show.id}/view`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <span className="cl-search-hit-text">
                          <strong>{title}</strong>
                          <span>{group}</span>
                        </span>
                        <ArrowUpRight size={18} aria-hidden="true" />
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {totalHits === 0 && (
            <p className="cl-search-empty" role="status">
              {loadingShows ? "Searching your library..." : "No matching courses, lessons or shows."}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
