import { useLayoutEffect, useRef, useState } from "react";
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
import type { CourseModel, Stop } from "./courses";
import type { LaneType } from "../../../src/contracts/watch.ts";
import { courseLane } from "../courseProgress";
import { Icon, Label, Progress } from "./primitives";
import { nextRoot } from "./links";

function CourseThumb({ model }: { model: CourseModel }) {
  return (
    <div className={"desk-thumb desk-thumb-" + model.course.rank} aria-hidden="true">
      <span>{shortCourse(model.course.title)}</span>
    </div>
  );
}

function BackLink({ href, children }: { href: string; children: string }) {
  return (
    <a className="desk-back" href={href}>
      <Icon name="book" />
      <span>{children}</span>
    </a>
  );
}

const laneNames: Record<LaneType, string> = { cantonese: "Cantonese", mandarin: "Mandarin" };

export function CourseLibrary({ models, lane }: { models: CourseModel[]; lane: LaneType }) {
  const lanes: LaneType[] = lane === "cantonese" ? ["cantonese", "mandarin"] : ["mandarin", "cantonese"];
  return (
    <>
      <div className="desk-head">
        <h1 tabIndex={-1}>{laneNames[lane]} courses</h1>
        <p className="desk-lead">Pick up where you stopped, or open a course to see its whole map.</p>
      </div>
      {lanes.map((language) => {
        const spoken = models.filter((model) => courseLane(model.course) === language);
        if (spoken.length === 0) {
          return language === lane ? <p key={language} className="desk-notice">No {laneNames[language]} course yet.</p> : null;
        }
        return (
          <section key={language} aria-label={laneNames[language] + " courses"}>
            {language !== lane && <h2 className="desk-library-other">Also in your library: {laneNames[language]}</h2>}
            <div className="desk-library">
              {spoken.map((model) => (
                <a key={model.course.id} className="desk-library-card" href={roadmapPage(model.course.id)}>
                  <CourseThumb model={model} />
                  <div className="desk-library-body">
                    <h3 className="desk-h4">{model.course.title}</h3>
                    <p className="desk-muted">
                      {model.next ? "Next: " + model.next.title : count(model.stops.length, "stop")}
                    </p>
                    <div className="desk-bar-meta">
                      <span>
                        {model.lessonsDone} / {model.lessonsTotal} lessons
                      </span>
                      <strong>{model.percent}%</strong>
                    </div>
                    <Progress value={model.percent} label={model.course.title + " progress"} />
                  </div>
                </a>
              ))}
            </div>
          </section>
        );
      })}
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
  return (
    <a
      className={"desk-stop desk-stop-" + stop.state}
      href={roadmapPage(model.course.id, stop.index)}
      aria-label={
        stop.title +
        " · " +
        stateText[stop.state] +
        (stop.total ? " · " + stop.done + " of " + stop.total + " done" : "")
      }
    >
      {stop.state === "current" && <span className="desk-continue-tag">CONTINUE</span>}
      <span className="desk-node">
        <Icon
          name={stop.state === "done" ? "check" : stop.state === "unavailable" ? "lock" : "book"}
        />
      </span>
      <span className="desk-stop-label">{stop.title}</span>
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

// The road re-lays itself at the widths the original used, measured from its own box.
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
  return (
    <>
      <BackLink href={nextRoot + "/courses"}>All courses</BackLink>
      <section className="desk-roadmap-head">
        <div>
          <Label tone="onDark">COURSE ROADMAP</Label>
          <h1 tabIndex={-1}>{model.course.title}</h1>
          <p>
            {model.lessonsDone + " of " + model.lessonsTotal + " saved lessons done"}
            {model.next ? ". Next: " + model.next.title + "." : "."}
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
  const firstLessonId = stop.lessons[0]?.id ?? "";
  const speakDrillHref =
    `${nextRoot}/speak?course=${encodeURIComponent(model.course.id)}` +
    `&module=${encodeURIComponent(stop.title)}` +
    (firstLessonId ? `&lesson=${encodeURIComponent(firstLessonId)}` : "");
  return (
    <>
      <BackLink href={roadmapPage(model.course.id)}>Course roadmap</BackLink>
      <div className="desk-module-head">
        <Label tone="tag">{stop.groupLabel.toUpperCase()}</Label>
        <h1 tabIndex={-1}>{stop.title}</h1>
        <p className="desk-muted">
          {stop.total
            ? stop.done + " of " + stop.total + " parts complete"
            : "These pages were not saved from the course."}
        </p>
      </div>
      <a className="desk-link" href={speakDrillHref}>
        <Icon name="mic" />
        <span>Drill this stop in Speak · Tone Mirror &amp; Ear Review</span>
        <Icon name="arrow" />
      </a>
      <ol className="desk-module-list">
        {stop.lessons.map((lesson) => {
          const { kind, label, icon } = lessonKind(lesson);
          const done = model.done.get(lesson.id);
          const current = model.next === lesson;
          const length = minutes(lesson);
          const body = (
            <>
              <span className="desk-part-dot">
                <Icon name={done ? "check" : icon} />
              </span>
              <span className="desk-part-type">{label.toUpperCase()}</span>
              <span className="desk-part-title">{lesson.title}</span>
              <span className="desk-part-meta">
                {length && <small>{length} min</small>}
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
            <span>{before.title}</span>
          </a>
        ) : (
          <span />
        )}
        {after && (
          <a className="desk-link" href={roadmapPage(model.course.id, after.index)}>
            <span>{after.title}</span>
            <Icon name="arrow" />
          </a>
        )}
      </nav>
    </>
  );
}
