import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Button } from "@ui-sdk/react/button";
import { ChevronRight, Play } from "lucide-react";
import type { FridgeLibraryItem } from "../api";
import type { FeedManifest, LaneType } from "../../../src/contracts/watch.ts";
import { courseLane, currentCourse, loadSelectedCourse } from "../courseProgress";
import { getFridgeTicket, prefetchFridgeFiles, safeFridgeMemberUrl } from "../fridgeData";
import { minutes, shortCourse, type CourseModel } from "../original/courses";
import { loadScreening, type ScreeningEntry } from "../screening";
import type { ClipFocus, CourseTarget } from "../shell";
import { feedCards } from "../watch/feed";
import type { Courses } from "./useCourses";
import "./rails.css";

const RAIL_CARDS = 9;
const IMAGE_TRIES = 4;
const RETRY_MS = 4_000;

interface PosterProps {
  title: string;
  image?: { libraryId: string; path: string };
  children?: ReactNode;
}

export function Poster({ title, image, children }: PosterProps) {
  const [src, setSrc] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  const { libraryId, path } = image ?? {};

  useEffect(() => {
    if (!libraryId || !path) return;
    let active = true;
    getFridgeTicket(libraryId).then(
      ({ base_url }) => {
        if (active) setSrc(safeFridgeMemberUrl(base_url, path));
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [libraryId, path]);

  const hue = [...title].reduce((sum, char) => (sum * 31 + (char.codePointAt(0) ?? 0)) % 360, 7);
  return (
    <span className="rl-poster" style={{ "--hue": hue } as CSSProperties}>
      <span className="rl-title-art" aria-hidden="true">{title}</span>
      {src && attempt < IMAGE_TRIES && (
        <img
          key={attempt}
          src={src}
          alt=""
          loading="lazy"
          data-ready={ready}
          onLoad={() => setReady(true)}
          onError={() => setTimeout(() => setAttempt((count) => count + 1), RETRY_MS)}
        />
      )}
      {children}
    </span>
  );
}

function Rail({ id, title, note, action, children }: {
  id: string;
  title: string;
  note?: ReactNode;
  action: { name: string; onClick: () => void };
  children: ReactNode;
}) {
  return (
    <section className="rl" aria-labelledby={id}>
      <header>
        <div>
          <h2 id={id}>{title}</h2>
          {note}
        </div>
        <Button className="rl-more" onClick={action.onClick}>
          {action.name} <ChevronRight size={18} aria-hidden="true" />
        </Button>
      </header>
      <ul>{children}</ul>
    </section>
  );
}

interface CardProps extends PosterProps {
  name: string;
  detail?: string;
  tag?: string;
  shape?: "wide" | "tall";
  first?: boolean;
  progress?: number;
  onOpen: () => void;
}

function Card({ name, detail, tag, shape = "wide", first = false, progress, onOpen, children, ...poster }: CardProps) {
  return (
    <li data-shape={shape} data-first={first}>
      <Button className="rl-card" onClick={onOpen}>
        <Poster {...poster}>
          {children}
          {tag && <span className="rl-tag">{tag}</span>}
          <span className="rl-play" aria-hidden="true"><Play size={18} fill="currentColor" /></span>
          {progress !== undefined && <span className="rl-progress"><i style={{ width: `${progress}%` }} /></span>}
        </Poster>
        <strong>{name}</strong>
        {detail && <span>{detail}</span>}
      </Button>
    </li>
  );
}

interface CourseRailProps {
  lane: LaneType;
  userId: string | null;
  courses: Courses;
  onOpenLesson: (target: CourseTarget) => void;
  onOpenCourse: (courseId: string) => void;
}

function upcoming(model: CourseModel) {
  const path = model.stops.flatMap((stop) =>
    stop.lessons.filter((lesson) => lesson.available).map((lesson) => ({ lesson, stop })),
  );
  const at = path.findIndex(({ lesson }) => lesson.id === model.next?.id);
  return at === -1 ? [] : path.slice(at).filter(({ lesson }) => !model.done.get(lesson.id)).slice(0, RAIL_CARDS);
}

export function CourseRail({ lane, userId, courses, onOpenLesson, onOpenCourse }: CourseRailProps) {
  const { libraryId, loading } = courses;
  const model = currentCourse(courses.models, lane, loadSelectedCourse(userId));
  const lessons = model ? upcoming(model) : [];
  const thumbs = lessons.flatMap(({ lesson }) => lesson.videos.slice(0, 1).map((video) => video.thumbPath)).filter(Boolean);
  const wanted = thumbs.join("\n");

  useEffect(() => {
    if (libraryId && wanted) void prefetchFridgeFiles(libraryId, wanted.split("\n"));
  }, [libraryId, wanted]);

  if (loading) {
    return (
      <section className="rl" aria-busy="true">
        <header><h2>Your course</h2><p role="status">Getting it out of the Fridge</p></header>
        <ul aria-hidden="true">{[1, 2, 3, 4].map((n) => <li key={n} data-shape="wide"><span className="rl-poster rl-waiting" /></li>)}</ul>
      </section>
    );
  }
  if (!model) return null;
  const others = courses.models.filter((entry) => entry !== model && courseLane(entry.course) === lane);
  const started = model.lessonsDone > 0 || model.recentAt !== "";
  return (
    <Rail
      id="rl-course"
      title={`${started ? "Keep going" : "Start your course"}: ${shortCourse(model.course.title)}`}
      note={
        <p>
          <progress max={model.lessonsTotal || 1} value={model.lessonsDone} aria-label="Course progress" />
          {model.lessonsDone} of {model.lessonsTotal} lessons
        </p>
      }
      action={{ name: "Course map", onClick: () => onOpenCourse(model.course.id) }}
    >
      {lessons.map(({ lesson, stop }, index) => {
        const time = minutes(lesson);
        const path = lesson.videos[0]?.thumbPath;
        return (
          <Card
            key={lesson.id}
            title={lesson.title}
            name={lesson.title}
            detail={stop.title}
            tag={index === 0 ? "Up next" : time ? `${time} min` : undefined}
            first={index === 0}
            image={libraryId && path ? { libraryId, path } : undefined}
            onOpen={() => onOpenLesson({ lessonId: lesson.id })}
          />
        );
      })}
      {others.map(({ course, percent, lessonsTotal }) => (
        <Card
          key={course.id}
          title={shortCourse(course.title)}
          name={course.title}
          detail={`${lessonsTotal} lessons · ${percent}%`}
          tag="Course"
          progress={percent}
          onOpen={() => onOpenCourse(course.id)}
        />
      ))}
    </Rail>
  );
}

interface ClipRailProps {
  lane: LaneType;
  libraryId: string;
  feed: FeedManifest;
  kidsOnly: boolean;
  onOpenClip: (focus: ClipFocus) => void;
  onOpenWatch: () => void;
}

export function ClipRail({ lane, libraryId, feed, kidsOnly, onOpenClip, onOpenWatch }: ClipRailProps) {
  const clips = feedCards({ feed, lane, kidsOnly, filter: "all", earBand: null });
  if (clips.length === 0) return null;
  return (
    <Rail
      id="rl-clips"
      title={lane === "cantonese" ? "Short clips in Cantonese" : "Short clips in Mandarin"}
      action={{ name: "Watch all", onClick: onOpenWatch }}
    >
      {clips.slice(0, 12).map((clip) => (
        <Card
          key={clip.clipId}
          shape="tall"
          title={clip.title}
          name={clip.title}
          detail={clip.show.title}
          tag={`${Math.max(1, Math.round(clip.durationMs / 1000))}s`}
          image={{ libraryId, path: clip.posterPath }}
          onOpen={() => onOpenClip({ clipId: clip.clipId })}
        />
      ))}
    </Rail>
  );
}

interface ShowRailProps {
  library: FridgeLibraryItem;
  onOpenShow: (id: string) => void;
  onOpenShows: () => void;
}

export function ShowRail({ library, onOpenShow, onOpenShows }: ShowRailProps) {
  const [shows, setShows] = useState<ScreeningEntry[]>([]);
  useEffect(() => {
    let active = true;
    loadScreening(library.library_id).then(
      (entries) => {
        if (active) setShows(entries.filter((entry) => entry.file));
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [library.library_id]);
  if (shows.length === 0) return null;
  return (
    <Rail id="rl-shows" title="Shows and movies" action={{ name: "See all", onClick: onOpenShows }}>
      {shows.slice(0, 12).map((show) => (
        <Card
          key={show.id}
          shape="tall"
          title={show.title}
          name={show.title}
          detail={show.group}
          onOpen={() => onOpenShow(show.id)}
        />
      ))}
    </Rail>
  );
}
