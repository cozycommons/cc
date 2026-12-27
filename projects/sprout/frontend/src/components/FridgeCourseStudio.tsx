import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Button } from "@ui-sdk/react/button";
import { ExternalLink, FileText, X } from "lucide-react";
import { fridgeApi, type FridgeLibraryItem, type FridgeMember, type Lane } from "../api";
import { courseModels, currentCourse, loadDoneSet, loadSelectedCourse, loadTouched, writeStored } from "../courseProgress";
import { getFridgeTicket, loadFridgeCatalog, peekFridgeTicket, safeFridgeMemberUrl } from "../fridgeData";
import { prefetchUpcomingLessons } from "../prefetch";
import { findCatalogLibrary, type CatalogPdf, type CatalogVideo, type SproutFridgeCatalog } from "../roadmapModel";
import {
  lessonPage,
  nextLessonInCourse,
  roadmapPage,
  type CourseModel,
  type Lesson,
  type Stop,
} from "../original/courses";
import { CourseLibrary, CourseRoadmap, CourseStop } from "../original/course-pages";
import { Icon } from "../original/primitives";
import { Critter } from "../critters/Critter";
import { cleanDisplayTitle, friendlyMediaError, SLOW_MEDIA_NOTICE } from "../library/displayText";
import {
  lessonMediaKey,
  loadManualUndone,
  recordManualLessonChoice,
} from "../library/playbackStore";
import { LessonDrill } from "../lesson/LessonDrill";
import type { CourseTarget, ShellProps } from "../shell";
import { EmptyShelf } from "./EmptyShelf";
import { FridgeVideo, type NextUpAction } from "./FridgeVideo";
import "../original/courses.css";
import "../original/cozy.css";
import "../library/library.css";

const READY_STATES = new Set(["filling", "hot"]);
const POLL_MS = 3500;
const MAX_POLLS = 36;

type LessonChoice = { userId: string | null; lessonId: string; done: boolean };

// Shared by every mount, so leaving Courses and coming back keeps a save that is still running.
const saving = new Map<string, LessonChoice>();
const failedSaveListeners = new Set<(actual: LessonChoice) => void>();

function withChoice(ids: Iterable<string>, { lessonId, done }: LessonChoice): Set<string> {
  const next = new Set(ids);
  if (done) next.add(lessonId);
  else next.delete(lessonId);
  return next;
}

export type StudioRoute =
  | { page: "courses" }
  | { page: "roadmap"; course: string }
  | { page: "stop"; course: string; stop: number }
  | { page: "lesson"; lesson: string }
  | { page: "speak" }
  | { page: "review" };

export function parseStudioRoute(href: string): StudioRoute {
  const [path = ""] = href.replace(/^#/, "").split("?");
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "roadmap" && parts[1]) {
    const stop = Number(parts[2]);
    return parts[2] !== undefined && Number.isInteger(stop)
      ? { page: "stop", course: parts[1], stop }
      : { page: "roadmap", course: parts[1] };
  }
  if (parts[0] === "lesson" && parts[1]) return { page: "lesson", lesson: parts[1] };
  if (parts[0] === "speak") return { page: "speak" };
  if (parts[0] === "review") return { page: "review" };
  return { page: "courses" };
}

function readyShare(member: FridgeMember | undefined): string {
  if (member?.state !== "filling" || !member.bytes_ready || member.size <= 0) return "";
  return ` ${Math.min(99, Math.floor((member.bytes_ready / member.size) * 100))}% ready.`;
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
  onShadow: ShellProps["onShadow"];
  onJumpSpeak?: () => void;
  onJumpReview?: () => void;
  lane: Lane;
  target?: CourseTarget | null;
  screeningLibraryId?: string | null;
  onOpenShow?: (showId: string) => void;
  onCatalogModels?: (models: CourseModel[]) => void;
}

export function FridgeCourseStudio({
  fridgeItems,
  userId,
  completedLessons,
  onToggleLessonDone,
  onShadow,
  onJumpSpeak,
  onJumpReview,
  lane,
  target = null,
  screeningLibraryId = null,
  onOpenShow,
  onCatalogModels,
}: FridgeCourseStudioProps) {
  const catalogLib = useMemo(() => findCatalogLibrary(fridgeItems), [fridgeItems]);
  const libsByLabel = useMemo(
    () => new Map(fridgeItems.map((item) => [item.label, item])),
    [fridgeItems],
  );

  const [catalog, setCatalog] = useState<SproutFridgeCatalog | null>(null);
  const [catalogBaseUrl, setCatalogBaseUrl] = useState<string | null>(null);
  const [catalogStatus, setCatalogStatus] = useState<"idle" | "loading" | "thawing" | "ready" | "error">("idle");
  const [catalogRetryTick, setCatalogRetryTick] = useState(0);
  const catalogLibId = catalogLib?.library_id ?? null;
  const [doneIds, setDoneIds] = useState<Set<string>>(() =>
    completedLessons !== undefined ? new Set(completedLessons) : loadDoneSet(userId),
  );
  const [manualUndone, setManualUndone] = useState<Set<string>>(() => loadManualUndone(userId));
  const [touchedAt, setTouchedAt] = useState<Map<string, string>>(() => loadTouched(userId));
  const [selectedCourseId, setSelectedCourseId] = useState<string | null>(() =>
    loadSelectedCourse(userId),
  );
  const [route, setRoute] = useState<StudioRoute>({ page: "courses" });
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (target?.lessonId) setRoute({ page: "lesson", lesson: target.lessonId });
    else if (target?.courseId) setRoute({ page: "roadmap", course: target.courseId });
  }, [target]);

  const [playerPhase, setPlayerPhase] = useState<"idle" | "opening" | "thawing" | "playing" | "failed">("idle");
  const [playerSrc, setPlayerSrc] = useState<string>("");
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [playerMember, setPlayerMember] = useState<FridgeMember | undefined>(undefined);
  const [playerAttempt, setPlayerAttempt] = useState(0);
  const [memberChecks, setMemberChecks] = useState(0);
  const [videoIndex, setVideoIndex] = useState(0);
  const [resumeSeekSec, setResumeSeekSec] = useState<number | undefined>(undefined);

  const [activePdf, setActivePdf] = useState<CatalogPdf | null>(null);
  const [pdfPhase, setPdfPhase] = useState<"idle" | "opening" | "thawing" | "ready" | "failed">("idle");
  const [pdfSrc, setPdfSrc] = useState<string>("");
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [pdfMember, setPdfMember] = useState<FridgeMember | undefined>(undefined);
  const [pdfAttempt, setPdfAttempt] = useState(0);

  const pollsRef = useRef(0);
  const pdfPollsRef = useRef(0);
  const forceTicketRefreshRef = useRef(false);
  const lastVideoTimeRef = useRef(0);
  const currentUserRef = useRef(userId);

  useEffect(() => {
    currentUserRef.current = userId;
    let done = completedLessons !== undefined ? new Set(completedLessons) : loadDoneSet(userId);
    for (const choice of saving.values()) {
      if (choice.userId === userId) done = withChoice(done, choice);
    }
    setDoneIds(done);
    setManualUndone(loadManualUndone(userId));
  }, [userId, completedLessons]);

  useEffect(() => {
    const putBack = (actual: LessonChoice) => {
      if (actual.userId === userId) setDoneIds((current) => withChoice(current, actual));
    };
    failedSaveListeners.add(putBack);
    return () => {
      failedSaveListeners.delete(putBack);
    };
  }, [userId]);

  const getTicket = useCallback(async (libraryId: string, forceRefresh = false): Promise<string> => {
    const ticket = await getFridgeTicket(libraryId, forceRefresh);
    return ticket.base_url;
  }, []);

  useEffect(() => {
    if (!catalogLibId) {
      setCatalog(null);
      setCatalogBaseUrl(null);
      setCatalogStatus("idle");
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    (async () => {
      setCatalogStatus("loading");
      try {
        const { catalog: parsed, baseUrl } = await loadFridgeCatalog(catalogLibId, {
          forceRefresh: catalogRetryTick > 0,
          signal: controller.signal,
          onThawing: () => {
            if (!cancelled) setCatalogStatus("thawing");
          },
        });
        if (cancelled) return;
        setCatalog(parsed);
        setCatalogBaseUrl(baseUrl);
        setCatalogStatus("ready");
      } catch {
        if (!cancelled) setCatalogStatus("error");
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

  useEffect(() => {
    onCatalogModels?.(models);
  }, [models, onCatalogModels]);

  const selected = useMemo(
    () => currentCourse(models, lane, selectedCourseId) ?? models[0],
    [models, lane, selectedCourseId],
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
        if (lesson.drill) labels.add(lesson.drill.fridgeLabel);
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

  const saveLesson = useCallback(
    async (courseId: string, first: LessonChoice) => {
      if (!onToggleLessonDone) return;
      const { userId: owner, lessonId } = first;
      const key = JSON.stringify([owner, lessonId]);
      const alreadySaving = saving.has(key);
      saving.set(key, first);
      if (alreadySaving) return;

      let saved = !first.done;
      let choice = first;
      do {
        choice = saving.get(key) ?? choice;
        try {
          await onToggleLessonDone(lessonId, courseId, choice.done);
          saved = choice.done;
        } catch {
          if (saving.get(key) === choice) break;
        }
      } while (currentUserRef.current === owner && saving.get(key)?.done !== saved);

      const wanted = saving.get(key)?.done;
      saving.delete(key);
      if (wanted === saved) return;
      const actual = { ...first, done: saved };
      writeStored(owner, "fridge-done", [...withChoice(loadDoneSet(owner), actual)]);
      failedSaveListeners.forEach((putBack) => putBack(actual));
    },
    [onToggleLessonDone],
  );

  const applyLessonDone = useCallback(
    (lessonId: string, courseId: string, nextCompleted: boolean, manual: boolean) => {
      const choice = { userId, lessonId, done: nextCompleted };
      const next = withChoice(doneIds, choice);
      writeStored(userId, "fridge-done", [...next]);
      setDoneIds(next);
      if (manual) {
        setManualUndone(recordManualLessonChoice(userId, lessonId, nextCompleted));
      }
      void saveLesson(courseId, choice);
    },
    [doneIds, userId, saveLesson],
  );

  const toggleDone = useCallback(
    (lessonId: string, courseId: string) => {
      applyLessonDone(lessonId, courseId, !doneIds.has(lessonId), true);
    },
    [applyLessonDone, doneIds],
  );

  const autoCompleteLesson = useCallback(
    (lessonId: string, courseId: string) => {
      if (doneIds.has(lessonId) || manualUndone.has(lessonId)) return;
      applyLessonDone(lessonId, courseId, true, false);
    },
    [applyLessonDone, doneIds, manualUndone],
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
    forceTicketRefreshRef.current = false;
    lastVideoTimeRef.current = 0;
    setResumeSeekSec(undefined);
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
    forceTicketRefreshRef.current = false;
    lastVideoTimeRef.current = 0;
    setResumeSeekSec(undefined);
    setVideoIndex(index);
    setMemberChecks((n) => n + 1);
    setPlayerAttempt(0);
    setPlayerError(null);
    setPlayerSrc("");
    setPlayerMember(undefined);
    setPlayerPhase("opening");
  }, []);

  const retryVideo = useCallback((resumeAtSec?: number) => {
    const keepSec = typeof resumeAtSec === "number" && Number.isFinite(resumeAtSec) && resumeAtSec > 0
      ? resumeAtSec
      : lastVideoTimeRef.current;
    pollsRef.current = 0;
    forceTicketRefreshRef.current = true;
    setResumeSeekSec(keepSec > 0 ? keepSec : undefined);
    setPlayerError(null);
    setPlayerSrc("");
    setPlayerAttempt((n) => n + 1);
    setMemberChecks((n) => n + 1);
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

  const retryLessonPdf = useCallback(() => {
    pdfPollsRef.current = 0;
    setPdfError(null);
    setPdfSrc("");
    setPdfAttempt((n) => n + 1);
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
      setPlayerError("This lesson has no video yet.");
      return;
    }
    const label = video.fridgeLabel ?? activeModel.course.fridgeLabel;
    const courseLib = libsByLabel.get(label);
    if (!courseLib) {
      setPlayerPhase("failed");
      setPlayerError("This video is still being added. Check back in a little while.");
      return;
    }

    const forceRefresh = forceTicketRefreshRef.current;
    forceTicketRefreshRef.current = false;

    if (!forceRefresh) {
      const cached = peekFridgeTicket(courseLib.library_id);
      if (cached) {
        const url = safeFridgeMemberUrl(cached.base_url, video.fridgePath);
        if (!url) {
          setPlayerPhase("failed");
          setPlayerError(friendlyMediaError(null, "video"));
          return;
        }
        setPlayerSrc(url);
        setPlayerPhase("playing");
        return;
      }
    }

    let cancelled = false;
    (async () => {
      try {
        const baseUrl = await getTicket(courseLib.library_id, forceRefresh);
        if (cancelled) return;
        const url = safeFridgeMemberUrl(baseUrl, video.fridgePath);
        if (!url) {
          setPlayerPhase("failed");
          setPlayerError(friendlyMediaError(null, "video"));
          return;
        }
        setPlayerSrc(url);
        setPlayerPhase("playing");
      } catch (err) {
        if (!cancelled) {
          setPlayerPhase("failed");
          setPlayerError(friendlyMediaError(err, "video"));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [playerPhase, playerAttempt, activeModel, activeLesson, activeVideo, libsByLabel, getTicket]);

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
        setPlayerError(SLOW_MEDIA_NOTICE);
        return;
      }
      try {
        const refreshed = await fetchMemberState(courseLib.library_id, video.fridgePath);
        setPlayerMember(refreshed);
        if (refreshed && READY_STATES.has(refreshed.state)) {
          if (lastVideoTimeRef.current > 0) setResumeSeekSec(lastVideoTimeRef.current);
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
      setPdfError("This guide is still being added. Check back in a little while.");
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const [baseUrl, member] = await Promise.all([
          getTicket(pdfLib.library_id, pdfAttempt > 0),
          fetchMemberState(pdfLib.library_id, activePdf.fridgePath),
        ]);
        if (cancelled) return;
        const url = safeFridgeMemberUrl(baseUrl, activePdf.fridgePath);
        if (!url) {
          setPdfPhase("failed");
          setPdfError(friendlyMediaError(null, "pdf"));
          return;
        }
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
          setPdfError(friendlyMediaError(err, "pdf"));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfPhase, pdfAttempt, activeModel, activePdf, libsByLabel, getTicket, fetchMemberState]);

  useEffect(() => {
    if (pdfPhase !== "thawing" || !activeModel || !activePdf) return;
    const pdfLabel = activeModel.course.pdfLabel || "sprout-pdfs";
    const pdfLib = libsByLabel.get(pdfLabel);
    if (!pdfLib) return;

    const timer = setTimeout(async () => {
      pdfPollsRef.current += 1;
      if (pdfPollsRef.current > MAX_POLLS) {
        setPdfPhase("failed");
        setPdfError(SLOW_MEDIA_NOTICE);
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
      <div className="sf-waiting" role="status">
        <span><Critter id="red-panda" /></span>
        <p>{catalogStatus === "thawing" ? "Getting your courses out of the Fridge. This can take a minute." : "Opening your courses"}</p>
      </div>
    );
  }

  if (catalogStatus === "error" || !catalog) {
    return (
      <section className="sf-shelf-empty">
        <span><Critter id="red-panda" mood="check" /></span>
        <h2>Your courses did not open</h2>
        <p role="alert">Try again in a moment.</p>
        <Button className="sf-btn" onClick={() => setCatalogRetryTick((n) => n + 1)}>
          Try again
        </Button>
      </section>
    );
  }

  if (models.length === 0) {
    return (
      <EmptyShelf title="No courses here yet">
        Courses you add to Cozy Fridge for Sprout show up here, with your progress.
      </EmptyShelf>
    );
  }

  if (route.page === "lesson" && lessonPlace) {
    const isLastVideoPart =
      lessonPlace.lesson.videos.length <= 1 || videoIndex >= lessonPlace.lesson.videos.length - 1;
    const explicitStart =
      target?.timestampSec && target.lessonId === activeLessonId && videoIndex === 0
        ? target.timestampSec
        : undefined;
    const mediaKey = activeVideo
      ? lessonMediaKey(lessonPlace.lesson.id, activeVideo.id)
      : lessonMediaKey(lessonPlace.lesson.id);

    return (
      <div ref={rootRef} className="sp-stack" onClickCapture={follow} data-testid="sprout-original-lesson">
        <LessonPage
          model={lessonPlace.model}
          stop={lessonPlace.stop}
          lesson={lessonPlace.lesson}
          videoIndex={videoIndex}
          userId={userId}
          mediaKey={mediaKey}
          done={doneIds.has(lessonPlace.lesson.id)}
          drill={
            lessonPlace.lesson.drill && (
              <LessonDrill
                key={lessonPlace.lesson.id}
                lessonId={lessonPlace.lesson.id}
                drill={lessonPlace.lesson.drill}
                library={libsByLabel.get(lessonPlace.lesson.drill.fridgeLabel) ?? null}
                userId={userId}
                onShadow={onShadow}
                onFinished={() => autoCompleteLesson(lessonPlace.lesson.id, lessonPlace.model.course.id)}
              />
            )
          }
          onToggleDone={() => toggleDone(lessonPlace.lesson.id, lessonPlace.model.course.id)}
          onAutoComplete={() => {
            if (isLastVideoPart) autoCompleteLesson(lessonPlace.lesson.id, lessonPlace.model.course.id);
          }}
          onNext={(next) => {
            autoCompleteLesson(lessonPlace.lesson.id, lessonPlace.model.course.id);
            go(lessonPage(next));
          }}
          player={{
            phase: playerPhase,
            src:
              playerSrc && explicitStart !== undefined
                ? `${playerSrc}#t=${explicitStart}`
                : playerSrc,
            error: playerError,
            member: playerMember,
            attempt: playerAttempt,
            video: activeVideo,
            initialTimeSec: resumeSeekSec ?? explicitStart,
            select: selectVideo,
            retry: retryVideo,
            onTimeChange: (seconds) => {
              lastVideoTimeRef.current = seconds;
            },
            onReady: () => setMemberChecks((n) => n + 1),
            onError: () => {
              if (lastVideoTimeRef.current > 0) setResumeSeekSec(lastVideoTimeRef.current);
              setPlayerPhase("thawing");
            },
          }}
          pdf={{
            active: activePdf,
            phase: pdfPhase,
            src: pdfSrc,
            error: pdfError,
            member: pdfMember,
            attempt: pdfAttempt,
            open: openLessonPdf,
            retry: retryLessonPdf,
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
            <CourseLibrary
              models={models}
              lane={lane}
              userId={userId}
              catalogBaseUrl={catalogBaseUrl}
              screeningLibraryId={screeningLibraryId}
              onOpenShow={onOpenShow}
            />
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
  videoIndex: number;
  userId: string | null;
  mediaKey: string;
  done: boolean;
  drill: ReactNode;
  onToggleDone: () => void;
  onAutoComplete: () => void;
  onNext: (next: Lesson) => void;
  player: {
    phase: "idle" | "opening" | "thawing" | "playing" | "failed";
    src: string;
    error: string | null;
    member: FridgeMember | undefined;
    attempt: number;
    video: CatalogVideo | undefined;
    initialTimeSec?: number;
    select: (index: number) => void;
    retry: (resumeAtSec?: number) => void;
    onTimeChange: (seconds: number) => void;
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
    retry: () => void;
    close: () => void;
  };
}

function clock(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function partLabel(video: CatalogVideo, index: number, lesson: Lesson): string {
  const cleanedVideo = cleanDisplayTitle(video.title, "");
  const cleanedLesson = cleanDisplayTitle(lesson.title, "");
  const name = cleanedVideo && cleanedVideo !== cleanedLesson ? `${index + 1}. ${cleanedVideo}` : `Part ${index + 1}`;
  return video.seconds > 0 ? `${name} · ${clock(video.seconds)}` : name;
}

function LessonPage({
  model,
  stop,
  lesson,
  videoIndex,
  userId,
  mediaKey,
  done,
  drill,
  onToggleDone,
  onAutoComplete,
  onNext,
  player,
  pdf,
}: LessonPageProps) {
  const index = stop.lessons.findIndex((entry) => entry.id === lesson.id);
  const previous = stop.lessons[index - 1];
  const nextInStop = stop.lessons[index + 1];
  const nextOverall = nextInStop?.available ? nextInStop : nextLessonInCourse(model, lesson);
  const notes = lesson.notes ?? [];
  const empty = lesson.videos.length === 0 && !lesson.pdfs?.length && notes.length === 0 && !lesson.drill;

  const practiceOnly = lesson.drill !== undefined && lesson.videos.length === 0;
  const lessonNav = (
    <div className="sp-row sp-row--between">
      {previous ? (
        <a className="sp-btn sp-btn--sm cl-lesson-action" href={lessonPage(previous)}>
          <Icon name="back" />
          Previous lesson
        </a>
      ) : (
        <span />
      )}
      {nextOverall && (
        <Button className="sp-btn--sm cl-lesson-action" onClick={() => onNext(nextOverall)}>
          Next lesson
          <Icon name="arrow" />
        </Button>
      )}
    </div>
  );

  const lessonTitle = cleanDisplayTitle(lesson.title, "Lesson");
  const courseTitle = cleanDisplayTitle(model.course.title, "Course");
  const stopTitle = cleanDisplayTitle(stop.title, "Stop");

  const nextVideoPart = lesson.videos[videoIndex + 1];
  const nextUp: NextUpAction | null = nextVideoPart
    ? {
        label: "Next part",
        title: partLabel(nextVideoPart, videoIndex + 1, lesson),
        onPlay: () => player.select(videoIndex + 1),
      }
    : nextOverall
      ? {
          label: "Next lesson",
          title: cleanDisplayTitle(nextOverall.title, "Next lesson"),
          onPlay: () => onNext(nextOverall),
        }
      : null;

  return (
    <>
      <a className="sp-btn sp-btn--ghost sp-btn--sm sp-lesson-back cl-lesson-action" href={roadmapPage(model.course.id, stop.index)}>
        <Icon name="back" />
        {stopTitle}
      </a>
      <div className={practiceOnly ? "ld-head" : "sp-fridge-stage"} aria-label="Lesson player" data-testid="sprout-lesson-view">
        <div className="sp-row sp-row--between">
          <div style={{ minWidth: 0, flex: "1 1 200px" }}>
            <strong className="cl-lesson-title">{lessonTitle}</strong>
            <div className="sp-muted cl-lesson-title" style={{ marginTop: 2 }}>
              {courseTitle}, {stopTitle}
            </div>
          </div>
          <div className="sp-row">
            <Button className="sp-btn--sm cl-lesson-action" onClick={onToggleDone}>
              <Icon name="check" />
              {done ? "Completed" : "Mark done"}
            </Button>
          </div>
        </div>

        {lesson.pdfs && lesson.pdfs.length > 0 && (
          <div className="sp-row">
            {lesson.pdfs.map((entry) => {
              const title = cleanDisplayTitle(entry.title, "Lesson guide");
              return (
                <Button key={entry.id} className="sp-btn--sm cl-lesson-action" onClick={() => pdf.open(entry)}>
                  <FileText size={14} aria-hidden="true" />
                  {title}
                  {entry.pages ? ` (${entry.pages}p)` : ""}
                </Button>
              );
            })}
          </div>
        )}

        {lesson.videos.length > 1 && (
          <div className="sp-row" role="group" aria-label="Lesson videos">
            {lesson.videos.map((video, part) => (
              <Button
                key={video.id}
                className={video === player.video ? "sp-btn--sm sp-btn--primary cl-lesson-action" : "sp-btn--sm cl-lesson-action"}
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
            No video, guide or notes are saved for this lesson.
          </p>
        )}

        {player.phase === "opening" && player.video && (
          <div className="cl-player-status" role="status">
            <p>Opening the video</p>
          </div>
        )}
        {player.phase === "thawing" && (
          <div className="cl-player-status" role="status">
            <p>Getting this video out of the Fridge.{readyShare(player.member)} It starts by itself.</p>
            <Button className="cl-player-btn" onClick={() => player.retry()}>
              Try again
            </Button>
          </div>
        )}
        {player.phase === "failed" && player.error && (
          <div className="cl-alert-box" role="alert">
            <p>{player.error}</p>
            <Button className="cl-player-btn" onClick={() => player.retry()}>
              Try again
            </Button>
          </div>
        )}
        {player.phase === "playing" && player.src && (
          <FridgeVideo
            key={`${player.video?.id}#${player.attempt}`}
            src={player.src}
            testId="sprout-studio-video"
            title={lessonTitle}
            userId={userId}
            mediaKey={mediaKey}
            initialTimeSec={player.initialTimeSec}
            nextUp={nextUp}
            onNearEnd={onAutoComplete}
            onTimeChange={player.onTimeChange}
            onReady={player.onReady}
            onError={player.onError}
            onRetry={player.retry}
          />
        )}

        {!practiceOnly && lessonNav}
      </div>

      {drill}
      {practiceOnly && lessonNav}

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
        <div className="sp-phrase-row sp-stack" data-testid="sprout-studio-pdf-panel" aria-label="Lesson guide">
          <div className="sp-row sp-row--between">
            <div className="sp-row">
              <FileText size={16} aria-hidden="true" />
              <strong className="cl-lesson-title">{cleanDisplayTitle(pdf.active.title, "Lesson guide")}</strong>
              {pdf.active.pages ? <span className="sp-pill">{pdf.active.pages} pages</span> : null}
            </div>
            <div className="sp-row">
              {pdf.phase === "ready" && pdf.src && (
                <a className="sp-btn sp-btn--sm cl-lesson-action" href={pdf.src} target="_blank" rel="noreferrer">
                  <ExternalLink size={14} aria-hidden="true" />
                  Open guide
                </a>
              )}
              <Button className="sp-btn--ghost sp-btn--sm cl-lesson-action" onClick={pdf.close}>
                <X size={14} aria-hidden="true" />
                Close
              </Button>
            </div>
          </div>
          {pdf.phase === "opening" && (
            <p role="status" className="sp-muted" style={{ margin: 0 }}>
              Opening the guide
            </p>
          )}
          {pdf.phase === "thawing" && (
            <p role="status" className="sp-muted" style={{ margin: 0 }}>
              Getting this guide out of the Fridge.{readyShare(pdf.member)} It opens by itself.
            </p>
          )}
          {pdf.phase === "failed" && pdf.error && (
            <div className="cl-alert-box" role="alert">
              <p>{pdf.error}</p>
              <Button className="sp-btn--sm cl-lesson-action" onClick={pdf.retry}>
                Try again
              </Button>
            </div>
          )}
          {pdf.phase === "ready" && pdf.src && (
            <iframe
              key={`${pdf.active.id}#${pdf.attempt}`}
              className="sp-fridge-pdf"
              src={pdf.src}
              title={cleanDisplayTitle(pdf.active.title, "Lesson guide")}
              data-testid="sprout-studio-pdf"
            />
          )}
        </div>
      )}
    </>
  );
}
