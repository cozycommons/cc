import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import {
  count,
  lessonKind,
  lessonPage,
  minutes,
  roadLayout,
  roadRows,
  roadmapPage,
  shortCourse,
  stopPercent,
} from "./courses";
import type { CourseModel, Lesson, Stop } from "./courses";
import type { LaneType } from "../../../src/contracts/watch.ts";
import { EmptyShelf } from "../components/EmptyShelf";
import { courseLane } from "../courseProgress";
import { safeFridgeMemberUrl } from "../fridgeData";
import { CourseCover } from "../library/CourseCover";
import { cleanDisplayTitle, formatTimeClock } from "../library/displayText";
import { LibrarySearchBar } from "../library/LibrarySearchBar";
import { loadAllPlaybackEntries, type PlaybackEntry } from "../library/playbackStore";
import { Icon, Label, Progress } from "./primitives";
import { nextRoot } from "./links";
import "../library/library.css";

function BackLink({ href, children }: { href: string; children: string }) {
  return (
    <a className="desk-back" href={href}>
      <Icon name="book" />
      <span>{children}</span>
    </a>
  );
}

const laneNames: Record<LaneType, string> = { cantonese: "Cantonese", mandarin: "Mandarin" };

type CourseFilter = "all" | "in_progress" | "not_started" | "finished";

const filterLabels: { key: CourseFilter; label: string; empty: string }[] = [
  { key: "all", label: "All", empty: "No courses here yet." },
  { key: "in_progress", label: "In progress", empty: "No courses in progress yet." },
  { key: "not_started", label: "Not started", empty: "Every course has already been started." },
  { key: "finished", label: "Finished", empty: "No finished courses yet." },
];

function lessonPlaybackFor(
  lesson: Lesson,
  entries: Record<string, PlaybackEntry>,
): PlaybackEntry | null {
  let latest: PlaybackEntry | null = null;
  for (const video of lesson.videos) {
    const entry = entries[`lesson:${lesson.id}:${video.id}`];
    if (entry && (!latest || entry.at > latest.at)) latest = entry;
  }
  const direct = entries[`lesson:${lesson.id}`];
  if (direct && (!latest || direct.at > latest.at)) latest = direct;
  return latest;
}

function courseStatus(
  model: CourseModel,
  hasSavedPlayback: boolean,
): Exclude<CourseFilter, "all"> {
  if (model.lessonsTotal > 0 && model.lessonsDone === model.lessonsTotal) return "finished";
  if (model.lessonsDone > 0 || model.recentAt !== "" || hasSavedPlayback) return "in_progress";
  return "not_started";
}

export interface CourseLibraryProps {
  models: CourseModel[];
  lane: LaneType;
  userId?: string | null;
  catalogBaseUrl?: string | null;
  screeningLibraryId?: string | null;
  onOpenShow?: (showId: string) => void;
}

export function CourseLibrary({
  models,
  lane,
  userId = null,
  catalogBaseUrl = null,
  screeningLibraryId = null,
  onOpenShow,
}: CourseLibraryProps) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<CourseFilter>("all");
  const lanes: LaneType[] = lane === "cantonese" ? ["cantonese", "mandarin"] : ["mandarin", "cantonese"];
  const playbackEntries = useMemo(() => loadAllPlaybackEntries(userId), [userId]);

  const continueItems = useMemo(() => {
    const items: {
      model: CourseModel;
      lesson: Lesson;
      resumeSec: number;
      progress: number;
      updatedAt: number;
      thumbUrl?: string;
    }[] = [];

    for (const model of models) {
      if (courseLane(model.course) !== lane) continue;
      let savedLesson: Lesson | null = null;
      let savedEntry: PlaybackEntry | null = null;
      for (const stop of model.stops) {
        for (const lesson of stop.lessons) {
          if (!lesson.available) continue;
          const entry = lessonPlaybackFor(lesson, playbackEntries);
          if (entry && (!savedEntry || entry.at > savedEntry.at)) {
            savedEntry = entry;
            savedLesson = lesson;
          }
        }
      }

      const targetLesson = savedLesson ?? (model.lessonsDone > 0 || model.recentAt !== "" ? model.next : undefined);
      if (!targetLesson) continue;
      const updatedAt = savedEntry?.at ?? (model.recentAt ? Date.parse(model.recentAt) || 0 : 0);
      const resumeSec = savedEntry && savedEntry.t >= 5 ? savedEntry.t : 0;
      const progress =
        savedEntry?.d && savedEntry.d > 0
          ? Math.min(99, Math.round((savedEntry.t / savedEntry.d) * 100))
          : model.percent;
      const thumbPath = targetLesson.videos[0]?.thumbPath;
      const thumbUrl =
        catalogBaseUrl && thumbPath ? safeFridgeMemberUrl(catalogBaseUrl, thumbPath) : undefined;

      items.push({ model, lesson: targetLesson, resumeSec, progress, updatedAt, thumbUrl });
    }

    return items.sort((a, b) => b.updatedAt - a.updatedAt);
  }, [models, playbackEntries, catalogBaseUrl, lane]);

  const statusByCourseId = useMemo(() => {
    const map = new Map<string, Exclude<CourseFilter, "all">>();
    for (const model of models) {
      let hasPlayback = false;
      for (const stop of model.stops) {
        for (const lesson of stop.lessons) {
          if (lessonPlaybackFor(lesson, playbackEntries)) {
            hasPlayback = true;
            break;
          }
        }
        if (hasPlayback) break;
      }
      map.set(model.course.id, courseStatus(model, hasPlayback));
    }
    return map;
  }, [models, playbackEntries]);

  if (models.length === 0) {
    return (
      <EmptyShelf title="No courses here yet">
        Courses you add to Cozy Fridge for Sprout show up here, with your progress.
      </EmptyShelf>
    );
  }

  const filteredModels =
    filter === "all"
      ? models
      : models.filter((model) => statusByCourseId.get(model.course.id) === filter);

  const activeFilterMeta = filterLabels.find((entry) => entry.key === filter) ?? filterLabels[0];

  return (
    <>
      <div className="desk-head">
        <h1 tabIndex={-1}>{laneNames[lane]} courses</h1>
        <p className="desk-lead">Pick up where you stopped, or open a course to see its whole map.</p>
      </div>

      <LibrarySearchBar
        query={search}
        onQueryChange={setSearch}
        models={models}
        screeningLibraryId={screeningLibraryId}
        onSelectShow={onOpenShow ? (show) => onOpenShow(show.id) : undefined}
      />

      {!search.trim() && filter === "all" && continueItems.length > 0 && (
        <section className="cl-continue" aria-labelledby="cl-continue-heading">
          <div className="cl-continue-head">
            <h2 id="cl-continue-heading">Continue</h2>
          </div>
          <ul className="cl-continue-grid">
            {continueItems.map(({ model, lesson, resumeSec, progress, thumbUrl }) => {
              const lessonTitle = cleanDisplayTitle(lesson.title, "Lesson");
              const courseTitle = cleanDisplayTitle(model.course.title, "Course");
              return (
                <li key={model.course.id}>
                  <a className="cl-continue-card" href={lessonPage(lesson)}>
                    <CourseCover
                      compact
                      title={lessonTitle}
                      lane={courseLane(model.course)}
                      rank={model.course.rank}
                      seed={model.course.id}
                      imageUrl={thumbUrl}
                      badge={resumeSec > 0 ? `Resume ${formatTimeClock(resumeSec)}` : "Up next"}
                      progress={progress}
                    />
                    <div className="cl-continue-body">
                      <strong>{lessonTitle}</strong>
                      <span>{courseTitle}</span>
                      {resumeSec > 0 ? (
                        <span className="cl-continue-resume">
                          Resume at {formatTimeClock(resumeSec)}
                        </span>
                      ) : (
                        <span>
                          {model.lessonsDone} of {model.lessonsTotal} lessons
                        </span>
                      )}
                    </div>
                  </a>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {!search.trim() && (
        <>
          <div className="cl-filters" role="group" aria-label="Filter courses by progress">
            {filterLabels.map((entry) => (
              <Button
                key={entry.key}
                className="cl-filter-pill"
                aria-pressed={filter === entry.key}
                onClick={() => setFilter(entry.key)}
              >
                {entry.label}
              </Button>
            ))}
          </div>

          {filteredModels.length === 0 ? (
            <div className="cl-empty-filter" role="status">
              <p>{activeFilterMeta.empty}</p>
              <Button className="cl-filter-pill" onClick={() => setFilter("all")}>
                Show all courses
              </Button>
            </div>
          ) : (
            lanes.map((language) => {
              const spoken = filteredModels.filter((model) => courseLane(model.course) === language);
              if (spoken.length === 0) {
                return language === lane && filter === "all" ? (
                  <p key={language} className="desk-notice">
                    No {laneNames[language]} course yet.
                  </p>
                ) : null;
              }
              return (
                <section key={language} aria-label={laneNames[language] + " courses"}>
                  {language !== lane && (
                    <h2 className="desk-library-other">Also in your library: {laneNames[language]}</h2>
                  )}
                  <div
                    className={
                      spoken.length === 1 ? "desk-library cl-library-single" : "desk-library"
                    }
                  >
                    {spoken.map((model) => {
                      const title = cleanDisplayTitle(model.course.title, "Course");
                      const status = statusByCourseId.get(model.course.id) ?? "not_started";
                      const statusLabel =
                        status === "finished"
                          ? "Finished"
                          : status === "in_progress"
                            ? "In progress"
                            : "Not started";
                      const nextText =
                        status === "finished"
                          ? "All lessons finished"
                          : model.next
                            ? "Next: " + cleanDisplayTitle(model.next.title, "Lesson")
                            : count(model.stops.length, "stop");
                      return (
                        <a
                          key={model.course.id}
                          className="desk-library-card"
                          href={roadmapPage(model.course.id)}
                        >
                          <CourseCover
                            title={shortCourse(title)}
                            lane={language}
                            rank={model.course.rank}
                            seed={model.course.id}
                            progress={model.percent}
                          />
                          <div className="desk-library-body">
                            <h3 className="desk-h4">{title}</h3>
                            <p className="desk-muted">{nextText}</p>
                            <div className="desk-bar-meta">
                              <span>
                                {model.lessonsDone} of {model.lessonsTotal} lessons
                              </span>
                              <strong>{model.percent}%</strong>
                            </div>
                            <Progress value={model.percent} label={title + " progress"} />
                            <span
                              className="cl-card-status"
                              data-state={
                                status === "finished"
                                  ? "done"
                                  : status === "in_progress"
                                    ? "active"
                                    : "todo"
                              }
                            >
                              {statusLabel}
                            </span>
                          </div>
                        </a>
                      );
                    })}
                  </div>
                </section>
              );
            })
          )}
        </>
      )}
    </>
  );
}

function Ring({ percent }: { percent: number }) {
  return (
    <div className="desk-ring">
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="32" cy="32" r="27" className="desk-ring-track" />
        <circle
          cx="32"
          cy="32"
          r="27"
          className="desk-ring-fill"
          pathLength="100"
          strokeDasharray={percent + " 100"}
        />
      </svg>
      <strong>{percent}%</strong>
    </div>
  );
}

const stateText = {
  done: "done",
  current: "current stop",
  started: "started",
  todo: "not started",
  unavailable: "not saved",
};

function StopLink({ model, stop }: { model: CourseModel; stop: Stop }) {
  const title = cleanDisplayTitle(stop.title, "Stop");
  return (
    <a
      className={"desk-stop desk-stop-" + stop.state}
      href={roadmapPage(model.course.id, stop.index)}
      aria-label={
        title +
        ", " +
        stateText[stop.state] +
        (stop.total ? ", " + stop.done + " of " + stop.total + " done" : "")
      }
    >
      {stop.state === "current" && <span className="desk-continue-tag">CONTINUE</span>}
      <span className="desk-node">
        <Icon
          name={stop.state === "done" ? "check" : stop.state === "unavailable" ? "lock" : "book"}
        />
      </span>
      <span className="desk-stop-label">{title}</span>
    </a>
  );
}

function Road({
  model,
  stops,
  cols,
  packed,
}: {
  model: CourseModel;
  stops: readonly Stop[];
  cols: number;
  packed: boolean;
}) {
  const road = roadRows(stops, cols, packed);
  return (
    <div className={"desk-road-stops" + (road.tall ? " is-tall" : "")}>
      <svg
        className="desk-road-svg"
        viewBox={"0 0 1000 " + road.viewHeight}
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        {road.lines.map((line) => (
          <path
            key={line.key}
            d={line.d}
            className={line.done ? "desk-road-line done" : "desk-road-line"}
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
      {road.rows.map((row, index) => (
        <div
          key={index}
          className={"desk-road-row desk-road-cols-" + cols + (row.reverse ? " is-reverse" : "")}
        >
          {row.cells.map((cell) => (
            <div key={cell.stop.index} className={"desk-road-cell" + (cell.dip ? " is-dip" : "")}>
              <StopLink model={model} stop={cell.stop} />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function GroupChip({ label }: { label: string }) {
  if (label.startsWith("Week "))
    return (
      <span className="desk-week">
        <small>WEEK</small>
        <b>{label.slice(5)}</b>
      </span>
    );
  return (
    <span className="desk-group-chip">
      <Icon name="map" />
      <b>{label.toUpperCase()}</b>
    </span>
  );
}

function useWidth() {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    setWidth(Math.round(node.clientWidth));
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width) setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return { box, width };
}

export function CourseRoadmap({ model }: { model: CourseModel }) {
  const score = stopPercent(model);
  const { box, width } = useWidth();
  const { packed, per, cols } = roadLayout(model, width || 900);
  const complete = score.total > 0 && score.done === score.total;
  const courseTitle = cleanDisplayTitle(model.course.title, "Course");
  const nextTitle = model.next ? cleanDisplayTitle(model.next.title, "Lesson") : null;
  return (
    <>
      <BackLink href={nextRoot + "/courses"}>All courses</BackLink>
      <section className="desk-roadmap-head">
        <div>
          <Label tone="onDark">COURSE ROADMAP</Label>
          <h1 tabIndex={-1}>{courseTitle}</h1>
          <p>
            {model.lessonsDone + " of " + model.lessonsTotal + " saved lessons done"}
            {nextTitle ? ". Next: " + nextTitle + "." : "."}
          </p>
        </div>
        <div className="desk-roadmap-score">
          <Ring percent={score.percent} />
          <small>
            {score.done} / {score.total} stops
          </small>
        </div>
      </section>
      <div
        ref={box}
        className={"desk-road" + (packed ? " desk-road-packed desk-road-per-" + per : "")}
      >
        {model.groups.map((group) => (
          <section key={group.label + group.stops[0]?.index} className="desk-road-group">
            <div className="desk-road-label">
              <GroupChip label={group.label} />
              <span className="desk-road-rule" />
            </div>
            <Road
              model={model}
              stops={group.stops}
              cols={packed ? Math.min(cols, group.stops.length) : cols}
              packed={packed}
            />
          </section>
        ))}
        <div className="desk-road-end">
          <span className={"desk-badge " + (complete ? "desk-badge-amber" : "desk-badge-gray")}>
            <Icon name="trophy" />
          </span>
          <p>Complete every stop to finish this course</p>
        </div>
      </div>
    </>
  );
}

export function CourseStop({ model, stop }: { model: CourseModel; stop: Stop }) {
  const before = model.stops[stop.index - 1];
  const after = model.stops[stop.index + 1];
  const stopTitle = cleanDisplayTitle(stop.title, "Stop");
  const firstLessonId = stop.lessons[0]?.id ?? "";
  const speakDrillHref =
    `${nextRoot}/speak?course=${encodeURIComponent(model.course.id)}` +
    `&module=${encodeURIComponent(stopTitle)}` +
    (firstLessonId ? `&lesson=${encodeURIComponent(firstLessonId)}` : "");
  return (
    <>
      <BackLink href={roadmapPage(model.course.id)}>Course roadmap</BackLink>
      <div className="desk-module-head">
        <Label tone="tag">{stop.groupLabel.toUpperCase()}</Label>
        <h1 tabIndex={-1}>{stopTitle}</h1>
        <p className="desk-muted">
          {stop.total
            ? stop.done + " of " + stop.total + " parts complete"
            : "These pages were not saved from the course."}
        </p>
      </div>
      <a className="desk-link" href={speakDrillHref}>
        <Icon name="mic" />
        <span>Drill this stop in Speak</span>
        <Icon name="arrow" />
      </a>
      <ol className="desk-module-list">
        {stop.lessons.map((lesson) => {
          const { kind, label, icon } = lessonKind(lesson);
          const done = model.done.get(lesson.id);
          const current = model.next === lesson;
          const length = minutes(lesson);
          const lessonTitle = cleanDisplayTitle(lesson.title, "Lesson");
          const body = (
            <>
              <span className="desk-part-dot">
                <Icon name={done ? "check" : icon} />
              </span>
              <span className="desk-part-type">{label.toUpperCase()}</span>
              <span className="desk-part-title">{lessonTitle}</span>
              <span className="desk-part-meta">
                {length ? (
                  <small>{length} min</small>
                ) : (
                  lesson.drill && lesson.drill.items > 0 && <small>{count(lesson.drill.items, "sentence")}</small>
                )}
                {done ? (
                  <span className="desk-status desk-status-done">Done</span>
                ) : current ? (
                  <span className="desk-status desk-status-current">Current</span>
                ) : (
                  !lesson.available && (
                    <span className="desk-status desk-status-missing">Not saved</span>
                  )
                )}
              </span>
            </>
          );
          return (
            <li
              key={lesson.id}
              className={
                "desk-part desk-part-" +
                kind +
                (done ? " is-done" : current ? " is-current" : "") +
                (lesson.available ? "" : " is-missing")
              }
            >
              {lesson.available ? (
                <a className="desk-part-card" href={lessonPage(lesson)}>
                  {body}
                </a>
              ) : (
                <div className="desk-part-card">{body}</div>
              )}
            </li>
          );
        })}
      </ol>
      <nav className="desk-module-nav" aria-label="Stops">
        {before ? (
          <a className="desk-link" href={roadmapPage(model.course.id, before.index)}>
            <Icon name="back" />
            <span>{cleanDisplayTitle(before.title, "Previous stop")}</span>
          </a>
        ) : (
          <span />
        )}
        {after && (
          <a className="desk-link" href={roadmapPage(model.course.id, after.index)}>
            <span>{cleanDisplayTitle(after.title, "Next stop")}</span>
            <Icon name="arrow" />
          </a>
        )}
      </nav>
    </>
  );
}
