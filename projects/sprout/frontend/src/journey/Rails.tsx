import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Button } from "@ui-sdk/react/button";
import { ArrowUpRight, ChevronLeft, ChevronRight, Play } from "lucide-react";
import type { FridgeLibraryItem } from "../api";
import type { FeedManifest } from "../../../src/contracts/watch.ts";
import { labelOf, type StarterLanguage } from "../languages";
import { courseLane, currentCourse, loadSelectedCourse } from "../courseProgress";
import { getFridgeTicket, prefetchFridgeFiles, safeFridgeMemberUrl } from "../fridgeData";
import { minutes, shortCourse, type CourseModel } from "../original/courses";
import { cleanDisplayTitle } from "../library/displayText";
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

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function Rail({
  id,
  title,
  note,
  action,
  itemCount,
  shape = "wide",
  children,
}: {
  id: string;
  title: string;
  note?: ReactNode;
  action: { name: string; onClick: () => void };
  itemCount: number;
  shape?: "wide" | "tall";
  children: ReactNode;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState({ prev: false, next: false });

  const measure = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const prev = el.scrollLeft > 4;
    const next = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setEdges((current) => (current.prev === prev && current.next === next ? current : { prev, next }));
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => {
      el.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [measure, itemCount]);

  function nudge(direction: -1 | 1) {
    const el = listRef.current;
    if (!el) return;
    const step = Math.max(240, Math.round(el.clientWidth * 0.8));
    const behavior = prefersReducedMotion() ? "auto" : "smooth";
    if (typeof el.scrollBy === "function") el.scrollBy({ left: direction * step, behavior });
    else el.scrollLeft += direction * step;
  }

  function handleKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const el = listRef.current;
    if (!el) return;
    const cards = [...el.querySelectorAll<HTMLElement>(".rl-card")];
    if (cards.length === 0) return;
    const current = cards.findIndex((card) => card === document.activeElement || card.contains(document.activeElement));
    if (current === -1) return;
    const nextIndex =
      event.key === "ArrowRight"
        ? Math.min(cards.length - 1, current + 1)
        : event.key === "ArrowLeft"
          ? Math.max(0, current - 1)
          : event.key === "Home"
            ? 0
            : cards.length - 1;
    if (nextIndex === current) return;
    event.preventDefault();
    const target = cards[nextIndex];
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }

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
      <div
        className="jr-rail-viewport"
        data-shape={shape}
        data-can-prev={edges.prev ? "true" : undefined}
        data-can-next={edges.next ? "true" : undefined}
      >
        <Button
          className="jr-rail-arrow"
          data-dir="prev"
          aria-label={`Scroll ${title} left`}
          disabled={!edges.prev}
          onClick={() => nudge(-1)}
        >
          <ChevronLeft size={20} aria-hidden="true" />
        </Button>
        <ul ref={listRef} className="jr-rail-track" onKeyDown={handleKeyDown}>
          {children}
        </ul>
        <Button
          className="jr-rail-arrow"
          data-dir="next"
          aria-label={`Scroll ${title} right`}
          disabled={!edges.next}
          onClick={() => nudge(1)}
        >
          <ChevronRight size={20} aria-hidden="true" />
        </Button>
      </div>
    </section>
  );
}

function RailSkeleton({
  title,
  status,
  shape,
  count,
  featuredFirst = false,
}: {
  title: string;
  status: string;
  shape: "wide" | "tall";
  count: number;
  featuredFirst?: boolean;
}) {
  return (
    <section className="rl jr-rail-skel" aria-busy="true">
      <header>
        <div>
          <h2>{title}</h2>
          <p role="status">{status}</p>
        </div>
        <span className="jr-rail-more-skel" aria-hidden="true" />
      </header>
      <div className="jr-rail-viewport" data-shape={shape}>
        <ul className="jr-rail-track" aria-hidden="true">
          {Array.from({ length: count }, (_, index) => (
            <li key={index} data-shape={shape} data-first={featuredFirst && index === 0 ? true : undefined}>
              <div className="jr-skel-card">
                <span className="rl-poster rl-waiting" />
                <span className="jr-skel-line jr-skel-title" />
                <span className="jr-skel-line jr-skel-sub" />
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

interface CardProps extends PosterProps {
  driveOnly?: boolean;
  name: string;
  detail?: string;
  tag?: string;
  shape?: "wide" | "tall";
  first?: boolean;
  progress?: number;
  onOpen: () => void;
}

function Card({ name, detail, tag, driveOnly, shape = "wide", first = false, progress, onOpen, children, ...poster }: CardProps) {
  return (
    <li data-shape={shape} data-first={first}>
      <Button className="rl-card" onClick={onOpen}>
        <Poster {...poster}>
          {children}
          {tag && <span className="rl-tag">{tag}</span>}
          <span className="rl-play" aria-hidden="true">
            {driveOnly ? <ArrowUpRight size={18} /> : <Play size={18} fill="currentColor" />}
          </span>
          {progress !== undefined && <span className="rl-progress"><i style={{ width: `${progress}%` }} /></span>}
        </Poster>
        <strong>{name}</strong>
        {detail && <span>{detail}</span>}
      </Button>
    </li>
  );
}

interface CourseRailProps {
  lane: StarterLanguage;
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

function reviewLessons(model: CourseModel) {
  return model.stops
    .flatMap((stop) => stop.lessons.filter((lesson) => lesson.available).map((lesson) => ({ lesson, stop })))
    .slice(0, RAIL_CARDS);
}

export function CourseRail({ lane, userId, courses, onOpenLesson, onOpenCourse }: CourseRailProps) {
  const { libraryId, loading, touched } = courses;
  const model = currentCourse(courses.models, lane, loadSelectedCourse(userId));
  const nextLessons = model ? upcoming(model) : [];
  const allDone = Boolean(model && model.lessonsTotal > 0 && nextLessons.length === 0);
  const lessons = model ? (allDone ? reviewLessons(model) : nextLessons) : [];
  const thumbs = lessons.flatMap(({ lesson }) => lesson.videos.slice(0, 1).map((video) => video.thumbPath)).filter(Boolean);
  const wanted = thumbs.join("\n");

  useEffect(() => {
    if (libraryId && wanted) void prefetchFridgeFiles(libraryId, wanted.split("\n"));
  }, [libraryId, wanted]);

  if (loading) {
    return (
      <RailSkeleton
        title="Your course"
        status="Getting it out of the Fridge"
        shape="wide"
        count={5}
        featuredFirst
      />
    );
  }
  if (!model) return null;
  const others = courses.models.filter((entry) => entry !== model && courseLane(entry.course) === lane);
  const started = model.lessonsDone > 0 || model.recentAt !== "";
  const heading = allDone
    ? `Finished: ${shortCourse(model.course.title)}`
    : `${started ? "Keep going" : "Start your course"}: ${shortCourse(model.course.title)}`;

  return (
    <Rail
      id="rl-course"
      title={heading}
      itemCount={lessons.length + others.length}
      shape="wide"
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
        const isResumed = !allDone && index === 0 && touched.has(lesson.id);
        const stopShare = stop.total > 0 && stop.done > 0 ? Math.round((stop.done / stop.total) * 100) : undefined;
        const tag = allDone
          ? "Done"
          : isResumed
            ? "Resume"
            : index === 0
              ? "Up next"
              : time
                ? `${time} min`
                : undefined;
        const detail = allDone
          ? `${stop.title} · Finished`
          : isResumed
            ? stop.done > 0 && stop.total > 1
              ? `${stop.title} · ${stop.done} of ${stop.total} done`
              : `${stop.title} · Last opened`
            : stop.done > 0 && stop.total > 1
              ? `${stop.title} · ${stop.done} of ${stop.total} done`
              : stop.title;

        return (
          <Card
            key={lesson.id}
            title={lesson.title}
            name={lesson.title}
            detail={detail}
            tag={tag}
            first={index === 0}
            progress={allDone ? 100 : index === 0 ? stopShare : undefined}
            image={libraryId && path ? { libraryId, path } : undefined}
            onOpen={() => onOpenLesson({ lessonId: lesson.id })}
          />
        );
      })}
      {others.map(({ course, percent, lessonsDone, lessonsTotal, next }) => {
        const finished = lessonsTotal > 0 && lessonsDone === lessonsTotal;
        const tag = finished ? "Finished" : lessonsDone > 0 ? `Resume · ${percent}%` : "Course";
        const detail = finished
          ? `${lessonsTotal} lessons done`
          : lessonsDone > 0 && next
            ? `Next: ${next.title}`
            : `${lessonsTotal} lessons`;
        return (
          <Card
            key={course.id}
            title={shortCourse(course.title)}
            name={course.title}
            detail={detail}
            tag={tag}
            progress={lessonsDone > 0 ? percent : undefined}
            onOpen={() => onOpenCourse(course.id)}
          />
        );
      })}
    </Rail>
  );
}

interface ClipRailProps {
  lane: StarterLanguage;
  libraryId: string;
  feed: FeedManifest;
  kidsOnly: boolean;
  onOpenClip: (focus: ClipFocus) => void;
  onOpenWatch: () => void;
}

export function ClipRail({ lane, libraryId, feed, kidsOnly, onOpenClip, onOpenWatch }: ClipRailProps) {
  const clips = feedCards({ feed, lane, kidsOnly, filter: "all", earBand: null });
  if (clips.length === 0) return null;
  const shown = clips.slice(0, 12);
  return (
    <Rail
      id="rl-clips"
      title={`Short clips in ${labelOf(lane)}`}
      itemCount={shown.length}
      shape="tall"
      action={{ name: "Watch all", onClick: onOpenWatch }}
    >
      {shown.map((clip) => (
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
  const [state, setState] = useState<{ libraryId: string; shows: ScreeningEntry[] | null }>({
    libraryId: library.library_id,
    shows: null,
  });

  useEffect(() => {
    let active = true;
    loadScreening(library.library_id).then(
      (entries) => {
        if (active) setState({ libraryId: library.library_id, shows: entries });
      },
      () => {
        if (active) setState({ libraryId: library.library_id, shows: [] });
      },
    );
    return () => {
      active = false;
    };
  }, [library.library_id]);

  const loaded = state.libraryId === library.library_id ? state.shows : null;
  if (loaded === null) {
    return <RailSkeleton title="Shows and movies" status="Opening your shows" shape="tall" count={6} />;
  }
  if (loaded.length === 0) return null;
  const ready = loaded.filter((show) => show.file);
  const seen = new Set<string>();
  const shown = (ready.length ? ready : loaded).filter((show) => {
    if (ready.length || show.kind !== "TV") return true;
    if (seen.has(show.group)) return false;
    seen.add(show.group);
    return true;
  }).slice(0, 12);
  return (
    <Rail
      id="rl-shows"
      title="Shows and movies"
      itemCount={shown.length}
      shape="tall"
      action={{ name: loaded.length > shown.length ? "See all " + loaded.length.toLocaleString() : "See all", onClick: onOpenShows }}
    >
      {shown.map((show) => (
        <Card
          key={show.id}
          shape="tall"
          title={cleanDisplayTitle(show.title, "Show")}
          name={cleanDisplayTitle(show.title, "Show")}
          detail={cleanDisplayTitle(show.group, "Collection")}
          driveOnly={!show.file}
          tag={show.file ? undefined : "In Drive"}
          onOpen={() => onOpenShow(show.id)}
        />
      ))}
    </Rail>
  );
}
