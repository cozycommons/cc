import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Button } from "@ui-sdk/react/button";
import { ExternalLink, FileText, Snowflake, X } from "lucide-react";
import type { CourseRef } from "../../../src/contracts/watch.ts";
import { fridgeApi, type FridgeLibraryItem, type FridgeMember } from "../api";
import { getFridgeTicket, loadFridgeCatalog, peekFridgeTicket } from "../fridgeData";
import { prefetchUpcomingLessons } from "../prefetch";
import { findCatalogLibrary, type CatalogPdf, type CatalogVideo, type SproutFridgeCatalog } from "../roadmapModel";
import {
  asCourse,
  courseModel,
  homeStart,
  lessonPage,
  roadmapPage,
  type CourseModel,
  type Lesson,
  type Stop,
} from "../original/courses";
import { CourseLibrary, CourseRoadmap, CourseStop } from "../original/course-pages";
import { DailyHome } from "../original/daily-home";
import { Icon } from "../original/primitives";
import { FridgeVideo } from "./FridgeVideo";
import "../original/courses.css";
import "../original/cozy.css";

const READY_STATES = new Set(["filling", "hot"]);
const POLL_MS = 3500;
const MAX_POLLS = 36;

export type StudioRoute =
  | { page: "home" }
  | { page: "courses" }
  | { page: "roadmap"; course: string }
  | { page: "stop"; course: string; stop: number }
  | { page: "lesson"; lesson: string }
  | { page: "speak" }
  | { page: "review" };

export function parseStudioRoute(href: string): StudioRoute {
  const [path = ""] = href.replace(/^#/, "").split("?");
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "courses") return { page: "courses" };
  if (parts[0] === "roadmap" && parts[1]) {
    const stop = Number(parts[2]);
    return parts[2] !== undefined && Number.isInteger(stop)
      ? { page: "stop", course: parts[1], stop }
      : { page: "roadmap", course: parts[1] };
  }
  if (parts[0] === "lesson" && parts[1]) return { page: "lesson", lesson: parts[1] };
  if (parts[0] === "speak") return { page: "speak" };
  if (parts[0] === "review") return { page: "review" };
  return { page: "home" };
}

function safeMemberUrl(baseUrl: string, memberPath: string): string | null {
  if (!baseUrl || !memberPath || memberPath.startsWith("/") || memberPath.includes("\\")) return null;
  const parts = memberPath.split("/");
  if (parts.some((segment) => !segment || segment === "." || segment === "..")) return null;
  return baseUrl + parts.map((segment) => encodeURIComponent(segment)).join("/");
}

function stateLabel(member: FridgeMember | undefined): string {
  if (!member) return "In Fridge";
  if (member.state === "hot") return "Hot";
  if (member.state === "queued") return "Queued";
  if (member.state === "filling") {
    if (member.size > 0 && member.bytes_ready && member.bytes_ready > 0) {
      const pct = Math.min(99, Math.floor((member.bytes_ready / member.size) * 100));
      return `Thawing (${pct}%)`;
    }
    return "Thawing";
  }
  return "Cold";
}

function storageKey(userId: string | null, name: string) {
  return `sprout:${userId ?? "local"}:${name}`;
}

function readStored(userId: string | null, name: string): unknown {
  try {
    const raw = window.localStorage.getItem(storageKey(userId, name));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeStored(userId: string | null, name: string, value: unknown): void {
  try {
    window.localStorage.setItem(storageKey(userId, name), JSON.stringify(value));
  } catch {
    return;
  }
}

function loadDoneSet(userId: string | null): Set<string> {
  const parsed = readStored(userId, "fridge-done");
  return Array.isArray(parsed)
    ? new Set(parsed.filter((x): x is string => typeof x === "string"))
    : new Set();
}

function loadTouched(userId: string | null): Map<string, string> {
  const parsed = readStored(userId, "fridge-touched");
  if (!parsed || typeof parsed !== "object") return new Map();
  return new Map(
    Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function loadSelectedCourse(userId: string | null): string | null {
  const parsed = readStored(userId, "course");
  return typeof parsed === "string" ? parsed : null;
}

function primaryModel(models: CourseModel[]) {
  return models.find((entry) => entry.course.title.endsWith("Kickstarter")) ?? models[0];
}

function courseModels(
  catalog: SproutFridgeCatalog,
  done: ReadonlySet<string>,
  touchedAt: ReadonlyMap<string, string>,
) {
  return catalog.courses.map((course) => courseModel(asCourse(course), { done, touchedAt }));
}

function selectedModel(models: CourseModel[], courseId: string | null) {
  return models.find((entry) => entry.course.id === courseId) ?? primaryModel(models);
}

export async function prefetchSavedProgress(
  fridgeItems: FridgeLibraryItem[],
  userId: string | null,
  completedLessons: string[] | undefined,
  signal: AbortSignal,
): Promise<void> {
  const catalogLib = findCatalogLibrary(fridgeItems);
  if (!catalogLib) return;
  const loaded = await loadFridgeCatalog(catalogLib.library_id, { signal }).catch(() => null);
  if (!loaded || signal.aborted) return;
  const done = completedLessons ? new Set(completedLessons) : loadDoneSet(userId);
  const model = selectedModel(
    courseModels(loaded.catalog, done, loadTouched(userId)),
    loadSelectedCourse(userId),
  );
  if (!model) return;
  await prefetchUpcomingLessons(model, new Map(fridgeItems.map((item) => [item.label, item])), signal);
}

function NotFound() {
  return (
    <>
      <div className="desk-head">
        <h1 tabIndex={-1}>Not found</h1>
        <p className="desk-lead">That course or lesson is not in your saved courses.</p>
      </div>
      <a className="desk-link" href="#/courses">
        <span>Course library</span>
        <Icon name="arrow" />
      </a>
    </>
  );
}

interface FridgeCourseStudioProps {
  fridgeItems: FridgeLibraryItem[];
  userId: string | null;
  completedLessons?: string[];
  onToggleLessonDone?: (lessonId: string, courseId: string, completed: boolean) => Promise<void> | void;
  onJumpSpeak?: () => void;
  onJumpReview?: () => void;
  initialMode?: "courses" | "roadmap";
  openLesson?: CourseRef | null;
}

export function FridgeCourseStudio({
  fridgeItems,
  userId,
  completedLessons,
  onToggleLessonDone,
  onJumpSpeak,
  onJumpReview,
  initialMode = "courses",
  openLesson = null,
}: FridgeCourseStudioProps) {
  const catalogLib = useMemo(() => findCatalogLibrary(fridgeItems), [fridgeItems]);
  const libsByLabel = useMemo(
    () => new Map(fridgeItems.map((item) => [item.label, item])),
    [fridgeItems],
  );

  const [catalog, setCatalog] = useState<SproutFridgeCatalog | null>(null);
  const [catalogStatus, setCatalogStatus] = useState<"idle" | "loading" | "thawing" | "ready" | "error">("idle");
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogRetryTick, setCatalogRetryTick] = useState(0);
  const catalogLibId = catalogLib?.library_id ?? null;
  const [doneIds, setDoneIds] = useState<Set<string>>(() =>
    completedLessons !== undefined ? new Set(completedLessons) : loadDoneSet(userId),
  );
  const [touchedAt, setTouchedAt] = useState<Map<string, string>>(() => loadTouched(userId));
  const [selectedCourseId, setSelectedCourseId] = useState<string | null>(() =>
    loadSelectedCourse(userId),
  );
  const [route, setRoute] = useState<StudioRoute>(() =>
    initialMode === "roadmap" ? { page: "home" } : { page: "courses" },
  );
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (openLesson) setRoute({ page: "lesson", lesson: openLesson.lessonId });
  }, [openLesson]);

  const [playerPhase, setPlayerPhase] = useState<"idle" | "opening" | "thawing" | "playing" | "failed">("idle");
  const [playerSrc, setPlayerSrc] = useState<string>("");
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [playerMember, setPlayerMember] = useState<FridgeMember | undefined>(undefined);
  const [playerAttempt, setPlayerAttempt] = useState(0);
  const [memberChecks, setMemberChecks] = useState(0);
  const [videoIndex, setVideoIndex] = useState(0);

  const [activePdf, setActivePdf] = useState<CatalogPdf | null>(null);
  const [pdfPhase, setPdfPhase] = useState<"idle" | "opening" | "thawing" | "ready" | "failed">("idle");
  const [pdfSrc, setPdfSrc] = useState<string>("");
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [pdfMember, setPdfMember] = useState<FridgeMember | undefined>(undefined);
  const [pdfAttempt, setPdfAttempt] = useState(0);

  const pollsRef = useRef(0);
  const pdfPollsRef = useRef(0);

  useEffect(() => {
    setDoneIds(completedLessons !== undefined ? new Set(completedLessons) : loadDoneSet(userId));
  }, [userId, completedLessons]);

  const getTicket = useCallback(async (libraryId: string): Promise<string> => {
    const ticket = await getFridgeTicket(libraryId);
    return ticket.base_url;
  }, []);

  useEffect(() => {
    if (!catalogLibId) {
      setCatalog(null);
      setCatalogStatus("idle");
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    (async () => {
      setCatalogStatus("loading");
      setCatalogError(null);
      try {
        const { catalog: parsed } = await loadFridgeCatalog(catalogLibId, {
          forceRefresh: catalogRetryTick > 0,
          signal: controller.signal,
          onThawing: () => {
            if (!cancelled) setCatalogStatus("thawing");
          },
        });
        if (cancelled) return;
        setCatalog(parsed);
        setCatalogStatus("ready");
      } catch (err) {
        if (!cancelled) {
          setCatalogStatus("error");
          setCatalogError(err instanceof Error ? err.message : "Could not load Sprout catalog");
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [catalogLibId, catalogRetryTick]);

  const models = useMemo(
    () => (catalog ? courseModels(catalog, doneIds, touchedAt) : []),
    [catalog, doneIds, touchedAt],
  );

  const selected = useMemo(
    () => selectedModel(models, selectedCourseId),
    [models, selectedCourseId],
  );

  const lessonPlace = useMemo(() => {
    if (route.page !== "lesson") return null;
    for (const model of models) {
      for (const stop of model.stops) {
        const lesson = stop.lessons.find((entry) => entry.id === route.lesson);
        if (lesson) return { model, stop, lesson };
      }
    }
    return null;
  }, [models, route]);
  const activeModel = lessonPlace?.model ?? null;
  const activeLesson = lessonPlace?.lesson ?? null;
  const activeLessonId = activeLesson?.id ?? null;
  const activeVideo = activeLesson?.videos[videoIndex] ?? activeLesson?.videos[0];

  const prefetchModel = activeModel ?? selected;
  useEffect(() => {
    if (!prefetchModel) return;
    const controller = new AbortController();
    void prefetchUpcomingLessons(prefetchModel, libsByLabel, controller.signal, activeLesson);
    const labels = new Set<string>([prefetchModel.course.fridgeLabel]);
    if (prefetchModel.course.pdfLabel) labels.add(prefetchModel.course.pdfLabel);
    for (const stop of prefetchModel.stops) {
      for (const lesson of stop.lessons) {
        for (const video of lesson.videos) {
          if (video.fridgeLabel) labels.add(video.fridgeLabel);
        }
      }
    }
    for (const label of labels) {
      const lib = libsByLabel.get(label);
      if (lib && !peekFridgeTicket(lib.library_id)) {
        void getFridgeTicket(lib.library_id).catch(() => undefined);
      }
    }
    return () => controller.abort();
  }, [prefetchModel, activeLesson, libsByLabel]);

  const chooseCourse = useCallback(
    (courseId: string) => {
      setSelectedCourseId(courseId);
      writeStored(userId, "course", courseId);
    },
    [userId],
  );

  const toggleDone = useCallback(
    (lessonId: string, courseId: string) => {
      const nextCompleted = !doneIds.has(lessonId);
      const next = new Set(doneIds);
      if (nextCompleted) next.add(lessonId);
      else next.delete(lessonId);
      writeStored(userId, "fridge-done", [...next]);
      setDoneIds(next);
      if (onToggleLessonDone) {
        void Promise.resolve(onToggleLessonDone(lessonId, courseId, nextCompleted)).catch(() => undefined);
      }
    },
    [doneIds, userId, onToggleLessonDone],
  );

  const closeLessonPdf = useCallback(() => {
    setActivePdf(null);
    setPdfPhase("idle");
    setPdfSrc("");
    setPdfError(null);
    setPdfMember(undefined);
  }, []);

  useEffect(() => {
    closeLessonPdf();
    setVideoIndex(0);
    pollsRef.current = 0;
    setPlayerAttempt(0);
    setPlayerError(null);
    setPlayerSrc("");
    setPlayerMember(undefined);
    if (!activeLessonId) {
      setPlayerPhase("idle");
      return;
    }
    setPlayerPhase("opening");
    setTouchedAt((prev) => {
      const next = new Map(prev);
      next.set(activeLessonId, new Date().toISOString());
      writeStored(userId, "fridge-touched", Object.fromEntries(next));
      return next;
    });
  }, [activeLessonId, userId, closeLessonPdf]);

  const go = useCallback(
    (href: string) => {
      const next = parseStudioRoute(href);
      if (next.page === "speak") {
        onJumpSpeak?.();
        return;
      }
      if (next.page === "review") {
        onJumpReview?.();
        return;
      }
      if (next.page === "roadmap" || next.page === "stop") chooseCourse(next.course);
      setRoute(next);
      rootRef.current?.scrollIntoView?.({ block: "start" });
    },
    [chooseCourse, onJumpSpeak, onJumpReview],
  );

  const follow = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
      const link = (event.target as Element).closest?.("a[href]");
      const href = link?.getAttribute("href");
      if (!href?.startsWith("#/")) return;
      event.preventDefault();
      go(href);
    },
    [go],
  );

  const fetchMemberState = useCallback(async (libraryId: string, targetPath: string): Promise<FridgeMember | undefined> => {
    let cursor: string | undefined;
    for (let pageIdx = 0; pageIdx < 6; pageIdx++) {
      const page = await fridgeApi.members(libraryId, cursor);
      const found = page.members.find((m) => m.path === targetPath);
      if (found) return found;
      if (!page.next) break;
      cursor = page.next;
    }
    return undefined;
  }, []);

  const selectVideo = useCallback((index: number) => {
    pollsRef.current = 0;
    setVideoIndex(index);
    setMemberChecks((n) => n + 1);
    setPlayerAttempt(0);
    setPlayerError(null);
    setPlayerSrc("");
    setPlayerMember(undefined);
    setPlayerPhase("opening");
  }, []);

  const openLessonPdf = useCallback((pdf: CatalogPdf) => {
    pdfPollsRef.current = 0;
    setPdfAttempt(0);
    setPdfError(null);
    setPdfSrc("");
    setPdfMember(undefined);
    setActivePdf(pdf);
    setPdfPhase("opening");
  }, []);

  useEffect(() => {
    if (playerPhase !== "opening" || !activeModel || !activeLesson) return;
    const video = activeVideo;
    if (!video) {
      setPlayerPhase("idle");
      return;
    }
    if (!video.fridgePath) {
      setPlayerPhase("failed");
      setPlayerError("This lesson does not have a frozen video in Fridge yet.");
      return;
    }
    const label = video.fridgeLabel ?? activeModel.course.fridgeLabel;
    const courseLib = libsByLabel.get(label);
    if (!courseLib) {
      setPlayerPhase("failed");
      setPlayerError(
        `Video pack "${label}" is still freezing into Fridge. Check back in a moment.`,
      );
      return;
    }

    const cached = peekFridgeTicket(courseLib.library_id);
    if (cached) {
      const url = safeMemberUrl(cached.base_url, video.fridgePath);
      if (!url) {
        setPlayerPhase("failed");
        setPlayerError("Invalid video path");
        return;
      }
      setPlayerSrc(url);
      setPlayerPhase("playing");
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const baseUrl = await getTicket(courseLib.library_id);
        if (cancelled) return;
        const url = safeMemberUrl(baseUrl, video.fridgePath);
        if (!url) throw new Error("Invalid video path");
        setPlayerSrc(url);
        setPlayerPhase("playing");
      } catch (err) {
        if (!cancelled) {
          setPlayerPhase("failed");
          setPlayerError(err instanceof Error ? err.message : "Could not open lesson video");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [playerPhase, activeModel, activeLesson, activeVideo, libsByLabel, getTicket]);

  const activeVideoPath = activeVideo?.fridgePath;
  const activeVideoLib = libsByLabel.get(
    activeVideo?.fridgeLabel ?? activeModel?.course.fridgeLabel ?? "",
  )?.library_id;
  useEffect(() => {
    if (!activeVideoLib || !activeVideoPath) return;
    let cancelled = false;
    fetchMemberState(activeVideoLib, activeVideoPath).then(
      (member) => {
        if (!cancelled) setPlayerMember(member);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [activeVideoLib, activeVideoPath, memberChecks, fetchMemberState]);

  useEffect(() => {
    if (playerPhase !== "thawing" || !activeModel || !activeLesson) return;
    const video = activeVideo;
    const courseLib = libsByLabel.get(video?.fridgeLabel ?? activeModel.course.fridgeLabel);
    if (!video?.fridgePath || !courseLib) return;

    const timer = setTimeout(async () => {
      pollsRef.current += 1;
      if (pollsRef.current > MAX_POLLS) {
        setPlayerPhase("failed");
        setPlayerError("Thaw timed out. Make sure one of your machines running fridge serve is online.");
        return;
      }
      try {
        const refreshed = await fetchMemberState(courseLib.library_id, video.fridgePath);
        setPlayerMember(refreshed);
        if (refreshed && READY_STATES.has(refreshed.state)) {
          setPlayerPhase("playing");
          return;
        }
        if (!refreshed || refreshed.state === "cold") {
          void fridgeApi.warm(courseLib.library_id, [video.fridgePath]).catch(() => undefined);
        }
      } catch {
        setPlayerAttempt((n) => n + 1);
        return;
      }
      setPlayerAttempt((n) => n + 1);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [playerPhase, playerAttempt, activeModel, activeLesson, activeVideo, libsByLabel, fetchMemberState]);

  useEffect(() => {
    if (pdfPhase !== "opening" || !activeModel || !activePdf) return;
    const pdfLabel = activeModel.course.pdfLabel || "sprout-pdfs";
    const pdfLib = libsByLabel.get(pdfLabel);
    if (!pdfLib) {
      setPdfPhase("failed");
      setPdfError(`PDF pack "${pdfLabel}" is not published in Fridge yet.`);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const [baseUrl, member] = await Promise.all([
          getTicket(pdfLib.library_id),
          fetchMemberState(pdfLib.library_id, activePdf.fridgePath),
        ]);
        if (cancelled) return;
        const url = safeMemberUrl(baseUrl, activePdf.fridgePath);
        if (!url) throw new Error("Invalid PDF path");
        setPdfSrc(url);
        setPdfMember(member);
        if (!member || member.state === "cold") {
          await fridgeApi.warm(pdfLib.library_id, [activePdf.fridgePath]);
          if (cancelled) return;
          const refreshed = await fetchMemberState(pdfLib.library_id, activePdf.fridgePath);
          if (!cancelled) setPdfMember(refreshed);
          if (!cancelled) setPdfPhase(refreshed && READY_STATES.has(refreshed.state) ? "ready" : "thawing");
        } else {
          setPdfPhase(READY_STATES.has(member.state) ? "ready" : "thawing");
        }
      } catch (err) {
        if (!cancelled) {
          setPdfPhase("failed");
          setPdfError(err instanceof Error ? err.message : "Could not open lesson PDF");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfPhase, activeModel, activePdf, libsByLabel, getTicket, fetchMemberState]);

  useEffect(() => {
    if (pdfPhase !== "thawing" || !activeModel || !activePdf) return;
    const pdfLabel = activeModel.course.pdfLabel || "sprout-pdfs";
    const pdfLib = libsByLabel.get(pdfLabel);
    if (!pdfLib) return;

    const timer = setTimeout(async () => {
      pdfPollsRef.current += 1;
      if (pdfPollsRef.current > MAX_POLLS) {
        setPdfPhase("failed");
        setPdfError("PDF thaw timed out. Make sure one of your machines running fridge serve is online.");
        return;
      }
      try {
        const refreshed = await fetchMemberState(pdfLib.library_id, activePdf.fridgePath);
        setPdfMember(refreshed);
        if (refreshed && READY_STATES.has(refreshed.state)) {
          setPdfPhase("ready");
          return;
        }
      } catch {
        setPdfAttempt((n) => n + 1);
        return;
      }
      setPdfAttempt((n) => n + 1);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [pdfPhase, pdfAttempt, activeModel, activePdf, libsByLabel, fetchMemberState]);

  if (!catalogLib) return null;

  if (catalogStatus === "loading" || catalogStatus === "thawing" || catalogStatus === "idle") {
    return (
      <section className="sp-card sp-stack" aria-label="Loading Sprout courses">
        <div className="sp-row sp-row--between">
          <div>
            <p className="sp-eyebrow">COURSES · COZY FRIDGE</p>
            <h2>Loading your course library…</h2>
          </div>
          <span className="sp-pill sp-pill--ok">
            <Snowflake size={13} aria-hidden="true" />
            {catalogStatus === "thawing" ? "Thawing catalog" : "Connecting"}
          </span>
        </div>
        <p className="sp-muted" role="status" style={{ margin: 0 }}>
          {catalogStatus === "thawing"
            ? "Thawing your encrypted Sprout catalog and thumbnails from Google Drive into the VPS hot cache…"
            : "Fetching your Sprout courses and roadmaps from Cozy Fridge…"}
        </p>
      </section>
    );
  }

  if (catalogStatus === "error" || !catalog || !selected) {
    return (
      <section className="sp-card sp-stack">
        <div className="sp-row sp-row--between">
          <div>
            <p className="sp-eyebrow">COURSES · COZY FRIDGE</p>
            <h2 style={{ margin: 0 }}>Could not load Sprout catalog</h2>
          </div>
          <Button
            className="sp-btn--primary sp-btn--sm"
            onClick={() => setCatalogRetryTick((n) => n + 1)}
          >
            Retry
          </Button>
        </div>
        <div className="sp-alert" role="alert">
          {catalogError || "Catalog unavailable"}
        </div>
        <p className="sp-muted" style={{ margin: 0 }}>
          If your course archive was cold in Google Drive, make sure a machine running <code>fridge serve</code> is online and click Retry.
        </p>
      </section>
    );
  }

  if (route.page === "home") {
    return (
      <div
        ref={rootRef}
        className="sp-original sprout-desktop portal-shell page-desk"
        onClickCapture={follow}
        data-testid="sprout-original-home"
      >
        <div className="sp-main">
          <section className="desk-view">
            <div className="desk-view-inner">
              <DailyHome data={{ selected, models, start: homeStart(selected) }} choose={chooseCourse} />
            </div>
          </section>
        </div>
      </div>
    );
  }

  if (route.page === "lesson" && lessonPlace) {
    return (
      <div ref={rootRef} className="sp-stack" onClickCapture={follow} data-testid="sprout-original-lesson">
        <LessonPage
          model={lessonPlace.model}
          stop={lessonPlace.stop}
          lesson={lessonPlace.lesson}
          done={doneIds.has(lessonPlace.lesson.id)}
          onToggleDone={() => toggleDone(lessonPlace.lesson.id, lessonPlace.model.course.id)}
          onNext={(next) => {
            if (!doneIds.has(lessonPlace.lesson.id)) {
              toggleDone(lessonPlace.lesson.id, lessonPlace.model.course.id);
            }
            go(lessonPage(next));
          }}
          player={{
            phase: playerPhase,
            src:
              playerSrc && openLesson?.timestampSec && openLesson.lessonId === activeLessonId && videoIndex === 0
                ? `${playerSrc}#t=${openLesson.timestampSec}`
                : playerSrc,
            error: playerError,
            member: playerMember,
            attempt: playerAttempt,
            video: activeVideo,
            select: selectVideo,
            onReady: () => setMemberChecks((n) => n + 1),
            onError: () => setPlayerPhase("thawing"),
          }}
          pdf={{
            active: activePdf,
            phase: pdfPhase,
            src: pdfSrc,
            error: pdfError,
            member: pdfMember,
            attempt: pdfAttempt,
            open: openLessonPdf,
            close: closeLessonPdf,
          }}
        />
      </div>
    );
  }

  const page = route.page === "courses" || route.page === "lesson" ? "courses" : "roadmap";
  const model =
    route.page === "roadmap" || route.page === "stop"
      ? models.find((entry) => entry.course.id === route.course)
      : undefined;
  const stop: Stop | undefined = route.page === "stop" ? model?.stops[route.stop] : undefined;

  return (
    <div
      ref={rootRef}
      className="sp-original sprout-desktop page-shell"
      onClickCapture={follow}
      data-testid={"sprout-original-" + page}
    >
      <div className="sp-main desk-view" data-page-ready={page}>
        <div className={"desk-view-inner desk-page-" + page}>
          {route.page === "lesson" && (
            <p className="desk-notice" role="status">
              That lesson isn’t in your saved courses. Here are the ones you have.
            </p>
          )}
          {page === "courses" ? (
            <CourseLibrary models={models} phone={false} />
          ) : route.page === "roadmap" ? (
            model ? <CourseRoadmap model={model} /> : <NotFound />
          ) : route.page === "stop" ? (
            model && stop ? <CourseStop model={model} stop={stop} /> : <NotFound />
          ) : (
            <NotFound />
          )}
        </div>
      </div>
    </div>
  );
}

interface LessonPageProps {
  model: CourseModel;
  stop: Stop;
  lesson: Lesson;
  done: boolean;
  onToggleDone: () => void;
  onNext: (next: Lesson) => void;
  player: {
    phase: "idle" | "opening" | "thawing" | "playing" | "failed";
    src: string;
    error: string | null;
    member: FridgeMember | undefined;
    attempt: number;
    video: CatalogVideo | undefined;
    select: (index: number) => void;
    onReady: () => void;
    onError: () => void;
  };
  pdf: {
    active: CatalogPdf | null;
    phase: "idle" | "opening" | "thawing" | "ready" | "failed";
    src: string;
    error: string | null;
    member: FridgeMember | undefined;
    attempt: number;
    open: (pdf: CatalogPdf) => void;
    close: () => void;
  };
}

function clock(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function partLabel(video: CatalogVideo, index: number, lesson: Lesson): string {
  const name = video.title && video.title !== lesson.title ? `${index + 1}. ${video.title}` : `Part ${index + 1}`;
  return video.seconds > 0 ? `${name} · ${clock(video.seconds)}` : name;
}

function LessonPage({ model, stop, lesson, done, onToggleDone, onNext, player, pdf }: LessonPageProps) {
  const index = stop.lessons.findIndex((entry) => entry.id === lesson.id);
  const previous = stop.lessons[index - 1];
  const next = stop.lessons[index + 1];
  const notes = lesson.notes ?? [];
  const empty = lesson.videos.length === 0 && !lesson.pdfs?.length && notes.length === 0;
  return (
    <>
      <a className="sp-btn sp-btn--ghost sp-btn--sm sp-lesson-back" href={roadmapPage(model.course.id, stop.index)}>
        <Icon name="back" />
        {stop.title}
      </a>
      <div className="sp-fridge-stage" aria-label="Sprout Fridge video player" data-testid="sprout-lesson-view">
        <div className="sp-row sp-row--between">
          <div>
            <strong>{lesson.title}</strong>
            <div className="sp-muted" style={{ marginTop: 2 }}>
              {model.course.title} · {stop.title}
            </div>
          </div>
          <div className="sp-row">
            {player.video && (
              <span className={player.member?.state === "hot" ? "sp-pill sp-pill--ok" : "sp-pill"}>
                {stateLabel(player.member)}
              </span>
            )}
            <Button className="sp-btn--sm" onClick={onToggleDone}>
              <Icon name="check" />
              {done ? "Completed" : "Mark done"}
            </Button>
          </div>
        </div>

        {lesson.pdfs && lesson.pdfs.length > 0 && (
          <div className="sp-row">
            {lesson.pdfs.map((entry) => (
              <Button key={entry.id} className="sp-btn--sm" onClick={() => pdf.open(entry)}>
                <FileText size={14} aria-hidden="true" />
                {entry.title}
                {entry.pages ? ` (${entry.pages}p)` : ""}
              </Button>
            ))}
          </div>
        )}

        {lesson.videos.length > 1 && (
          <div className="sp-row" role="group" aria-label="Lesson videos">
            {lesson.videos.map((video, part) => (
              <Button
                key={video.id}
                className={video === player.video ? "sp-btn--sm sp-btn--primary" : "sp-btn--sm"}
                aria-pressed={video === player.video}
                onClick={() => player.select(part)}
              >
                {partLabel(video, part, lesson)}
              </Button>
            ))}
          </div>
        )}

        {empty && (
          <p className="sp-muted" style={{ margin: 0 }}>
            No video, PDF or notes are saved for this lesson.
          </p>
        )}

        {player.phase === "opening" && player.video && (
          <p role="status" className="sp-muted" style={{ margin: 0 }}>
            Requesting playback ticket from Fridge…
          </p>
        )}
        {player.phase === "thawing" && (
          <p role="status" className="sp-muted" style={{ margin: 0 }}>
            Thawing from your Google Drive freezer into the VPS hot cache: {stateLabel(player.member)}. Checking every few seconds…
          </p>
        )}
        {player.phase === "failed" && player.error && (
          <div className="sp-alert" role="alert">
            {player.error}
          </div>
        )}
        {player.phase === "playing" && player.src && (
          <FridgeVideo
            key={`${player.video?.id}#${player.attempt}`}
            src={player.src}
            testId="sprout-studio-video"
            onReady={player.onReady}
            onError={player.onError}
          />
        )}

        <div className="sp-row sp-row--between">
          {previous ? (
            <a className="sp-btn sp-btn--sm" href={lessonPage(previous)}>
              <Icon name="back" />
              Previous lesson
            </a>
          ) : (
            <span />
          )}
          {next && (
            <Button className="sp-btn--sm" onClick={() => onNext(next)}>
              Next lesson
              <Icon name="arrow" />
            </Button>
          )}
        </div>
      </div>

      {notes.length > 0 && (
        <section className="sp-card sp-stack" aria-label="Lesson notes" data-testid="sprout-lesson-notes">
          <p className="sp-eyebrow">NOTES</p>
          {notes.map((note, position) => (
            <p key={position} style={{ margin: 0, whiteSpace: "pre-wrap" }}>
              {note}
            </p>
          ))}
        </section>
      )}

      {pdf.active && (
        <div className="sp-phrase-row sp-stack" data-testid="sprout-studio-pdf-panel" aria-label="Lesson PDF guide">
          <div className="sp-row sp-row--between">
            <div className="sp-row">
              <FileText size={16} aria-hidden="true" />
              <strong>{pdf.active.title}</strong>
              {pdf.active.pages ? <span className="sp-pill">{pdf.active.pages} pages</span> : null}
              <span className={pdf.member?.state === "hot" ? "sp-pill sp-pill--ok" : "sp-pill"}>
                {stateLabel(pdf.member)}
              </span>
            </div>
            <div className="sp-row">
              {pdf.phase === "ready" && pdf.src && (
                <a className="sp-btn sp-btn--sm" href={pdf.src} target="_blank" rel="noreferrer">
                  <ExternalLink size={14} aria-hidden="true" />
                  Open PDF
                </a>
              )}
              <Button className="sp-btn--ghost sp-btn--sm" onClick={pdf.close}>
                <X size={14} aria-hidden="true" />
                Close
              </Button>
            </div>
          </div>
          {pdf.phase === "opening" && (
            <p role="status" className="sp-muted" style={{ margin: 0 }}>
              Opening lesson PDF from Cozy Fridge…
            </p>
          )}
          {pdf.phase === "thawing" && (
            <p role="status" className="sp-muted" style={{ margin: 0 }}>
              Thawing PDF from Google Drive into the VPS hot cache: {stateLabel(pdf.member)}. Checking every few seconds…
            </p>
          )}
          {pdf.phase === "failed" && pdf.error && (
            <div className="sp-alert" role="alert">
              {pdf.error}
            </div>
          )}
          {pdf.phase === "ready" && pdf.src && (
            <iframe
              key={`${pdf.active.id}#${pdf.attempt}`}
              className="sp-fridge-pdf"
              src={pdf.src}
              title={pdf.active.title}
              data-testid="sprout-studio-pdf"
            />
          )}
        </div>
      )}
    </>
  );
}
